import { Router, Request, Response } from 'express';
import { MovieModel } from '../models/Movie';
import { StorefrontSettingsModel } from '../models/StorefrontSettings';
import { OrderModel } from '../models/Order';
import { memoryStore, getDBStatus, DEFAULT_UPI_CONFIG } from '../db';
import {
  buildUpiPaymentUri,
  validateUpiVpa,
  resolveUpiConfig,
  maskUpiVpa,
  maskUpiUri,
} from '../upi';
import {
  getAdminAccessCode,
  createSessionToken,
  setAdminSessionCookie,
  clearAdminSessionCookie,
  verifySessionToken,
  loginRateLimiter,
  requireAdminAuth,
} from '../auth';
import multer from 'multer';
import {
  getPosterStreamFromGridFS,
  storePosterInGridFS,
  deletePosterFromGridFS,
  validateImageBuffer,
} from '../posterStorage';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
});

export const publicRouter = Router();

// Helper: Extract numeric price from string (e.g. "₹149" -> 149)
function extractNumericPrice(priceStr: string): number {
  if (!priceStr) return 149;
  const cleaned = priceStr.replace(/[^0-9.]/g, '');
  const parsed = parseFloat(cleaned);
  return isNaN(parsed) || parsed <= 0 ? 149 : Math.floor(parsed);
}

// Helper: Resolve active & available QR options from settings/upiConfig
function resolveQrOptions(upiConfig: any, fallbackVpa: string, fallbackPayee: string) {
  const rawOptions = Array.isArray(upiConfig?.qrOptions) ? upiConfig.qrOptions : [];

  if (rawOptions.length > 0) {
    return rawOptions
      .map((item: any, idx: number) => ({
        id: String(item.id || `qr-${idx + 1}`),
        provider: item.provider || 'custom',
        label: String(item.label || `QR ${idx + 1}`),
        upiVpa: String(item.upiVpa || fallbackVpa || '').trim(),
        payeeName: String(item.payeeName || fallbackPayee || 'FlixVault').trim(),
        qrImageUrl: item.qrImageUrl ? String(item.qrImageUrl) : undefined,
        isActive: item.isActive !== false,
        limitReached: !!item.limitReached,
        priority: typeof item.priority === 'number' ? item.priority : idx + 1,
        note: item.note ? String(item.note) : undefined,
      }))
      .sort((a: any, b: any) => a.priority - b.priority);
  }

  return [
    {
      id: 'qr-primary',
      provider: 'slice',
      label: 'Primary UPI QR',
      upiVpa: fallbackVpa,
      payeeName: fallbackPayee,
      isActive: true,
      limitReached: false,
      priority: 1,
    },
  ];
}

// Helper: Build Telegram invite link if available on movie or settings
function resolveTelegramInviteLink(movie: any, settings: any): string {
  const directLink =
    movie?.telegramInviteLink ||
    movie?.inviteLink ||
    settings?.telegramConfig?.defaultInviteLink ||
    settings?.telegramInviteLink ||
    '';

  if (typeof directLink === 'string' && /^https?:\/\/t\.me\//i.test(directLink.trim())) {
    return directLink.trim();
  }

  const channelRef = String(
    movie?.telegramChannelId ||
      settings?.telegramConfig?.channelNamePlaceholder ||
      settings?.telegramConfig?.botUsername ||
      ''
  ).trim();

  if (!channelRef) return '';
  if (/^https?:\/\//i.test(channelRef)) return channelRef;

  const cleanHandle = channelRef.replace(/^@/, '');
  if (/^[a-zA-Z0-9_]{3,}$/.test(cleanHandle)) {
    return `https://t.me/${cleanHandle}`;
  }

  return '';
}

// Helper: Fetch all orders across DB or memoryStore
async function getAllOrdersRecordList() {
  const dbStatus = getDBStatus();
  if (dbStatus.connected) {
    return await OrderModel.find({}).lean();
  }
  return Array.isArray(memoryStore.orders) ? memoryStore.orders : [];
}

// Helper: Save order updates in DB or memoryStore
async function updateOrderRecord(orderId: string, patch: Record<string, any>) {
  const dbStatus = getDBStatus();
  if (dbStatus.connected) {
    return await OrderModel.findOneAndUpdate(
      { orderId },
      { $set: patch },
      { new: true }
    ).lean();
  }

  const idx = memoryStore.orders.findIndex((o: any) => o.orderId === orderId);
  if (idx === -1) return null;
  memoryStore.orders[idx] = { ...memoryStore.orders[idx], ...patch };
  return memoryStore.orders[idx];
}

// Public: Health and Database connection status
publicRouter.get('/health', (_req: Request, res: Response) => {
  const dbStatus = getDBStatus();
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    database: dbStatus,
    paymentMode: 'UPI_MANUAL_UTR_AND_MULTI_QR',
  });
});

// Public: Fetch enabled movies for public storefront (No Auth Required)
publicRouter.get('/movies', async (_req: Request, res: Response) => {
  try {
    const dbStatus = getDBStatus();
    let movies: any[] = [];

    if (dbStatus.connected) {
      movies = await MovieModel.find({ isEnabled: { $ne: false } })
        .sort({ isFeatured: -1, createdAt: -1 })
        .lean();
    } else {
      movies = memoryStore.movies.filter((m: any) => m.isEnabled !== false);
    }

    const sanitized = movies.map((m) => ({
      id: m.id,
      title: m.title,
      tagline: m.tagline,
      synopsis: m.synopsis,
      year: m.year,
      duration: m.duration,
      rating: m.rating,
      genres: m.genres,
      priceSample: m.priceSample,
      accessType: 'pay_per_movie',
      accessLabel: `Pay per Movie · ${m.priceSample}`,
      resolution: m.resolution,
      audio: m.audio,
      director: m.director,
      cast: m.cast,
      isFeatured: !!m.isFeatured,
      isEnabled: m.isEnabled !== false,
      artwork: m.artwork,
      customPosterUrl: m.customPosterUrl,
      posterStorageId: m.posterStorageId,
      posterContentType: m.posterContentType,
      posterUpdatedAt: m.posterUpdatedAt,
    }));

    res.json({
      movies: sanitized,
      count: sanitized.length,
      storage: dbStatus.connected ? 'mongodb' : 'memory-fallback',
    });
  } catch (err: any) {
    console.error('Error fetching public movies:', err);
    res.status(500).json({ error: 'Failed to retrieve movies from catalog.' });
  }
});

// Public: Fetch general storefront settings + QR options + support info
publicRouter.get('/settings', async (_req: Request, res: Response) => {
  try {
    const dbStatus = getDBStatus();
    let settings: any = null;

    if (dbStatus.connected) {
      settings = await StorefrontSettingsModel.findOne({ key: 'global' }).lean();
    } else {
      settings = memoryStore.settings;
    }

    const rawVpa = settings?.upiConfig?.upiVpa || DEFAULT_UPI_CONFIG.upiVpa;
    const rawPayee = settings?.upiConfig?.payeeName || DEFAULT_UPI_CONFIG.payeeName;
    const resolvedUpi = resolveUpiConfig(rawVpa, rawPayee);
    const qrOptions = resolveQrOptions(
      settings?.upiConfig,
      resolvedUpi.upiVpa,
      resolvedUpi.payeeName
    );
    const supportUrl =
      settings?.upiConfig?.supportUrl ||
      settings?.supportUrl ||
      'https://t.me/Owner_helpbot';

    res.json({
      featuredMovieId: settings?.featuredMovieId || 'mv-001',
      storefrontMaxTitles: settings?.storefrontMaxTitles || 5,
      supportUrl,
      upiConfig: {
        upiVpa: resolvedUpi.upiVpa,
        payeeName: resolvedUpi.payeeName,
        qrOptions,
        supportUrl,
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve storefront settings.' });
  }
});

// ============================================================================
// UPI ORDER CREATION, MANUAL UTR VERIFICATION & RECOVERY
// ============================================================================

// POST /api/orders/create: Generate server-validated UPI Payment Order
publicRouter.post('/orders/create', async (req: Request, res: Response) => {
  try {
    const { movieId, qrProvider } = req.body || {};

    if (!movieId || typeof movieId !== 'string') {
      res.status(400).json({ error: 'movieId is required to generate a payment order.' });
      return;
    }

    const dbStatus = getDBStatus();
    let movie: any = null;
    let upiConfig: any = DEFAULT_UPI_CONFIG;
    let settingsDoc: any = null;

    if (dbStatus.connected) {
      movie = await MovieModel.findOne({ id: movieId, isEnabled: { $ne: false } }).lean();
      settingsDoc = await StorefrontSettingsModel.findOne({ key: 'global' }).lean();
      if (settingsDoc?.upiConfig) {
        upiConfig = settingsDoc.upiConfig;
      }
    } else {
      movie = memoryStore.movies.find((m: any) => m.id === movieId && m.isEnabled !== false);
      settingsDoc = memoryStore.settings;
      if (memoryStore.settings?.upiConfig) {
        upiConfig = memoryStore.settings.upiConfig;
      }
    }

    if (!movie) {
      res.status(404).json({ error: 'Movie not found or not currently available for purchase.' });
      return;
    }

    const basePrice = extractNumericPrice(movie.priceSample);
    const randomPaise = Math.floor(Math.random() * 95) + 5;
    const payableAmount = Number((basePrice + randomPaise / 100).toFixed(2));

    const timestampPart = Date.now().toString(36).toUpperCase();
    const randomPart = Math.floor(1000 + Math.random() * 9000);
    const orderId = `FLX-${timestampPart}-${randomPart}`;

    const resolvedUpi = resolveUpiConfig(upiConfig?.upiVpa, upiConfig?.payeeName);
    const qrOptions = resolveQrOptions(
      upiConfig,
      resolvedUpi.upiVpa,
      resolvedUpi.payeeName
    );

    // Pick requested provider if active & not limitReached, otherwise first active non-limited QR
    const requestedOption = qrProvider
      ? qrOptions.find(
          (q: any) =>
            (String(q.provider).toLowerCase() === String(qrProvider).toLowerCase() ||
              String(q.id).toLowerCase() === String(qrProvider).toLowerCase()) &&
            q.isActive &&
            !q.limitReached
        )
      : null;

    const chosenOption =
      requestedOption ||
      qrOptions.find((q: any) => q.isActive && !q.limitReached) ||
      qrOptions[0];

    const candidateVpa = chosenOption?.upiVpa || resolvedUpi.upiVpa;
    const vpaValidation = validateUpiVpa(candidateVpa);
    if (!vpaValidation.isValid || !vpaValidation.vpa) {
      res.status(400).json({
        error: vpaValidation.error || 'UPI payments are not configured on this server.',
        code: 'UPI_VPA_CONFIG_REQUIRED',
        details:
          'A valid UPI VPA (e.g. yourname@okhdfcbank or merchant@paytm) must be configured in server environment (UPI_VPA) or Admin Settings before payment orders can be generated.',
      });
      return;
    }

    const upiVpa = vpaValidation.vpa;
    const upiPayeeName = (
      chosenOption?.payeeName ||
      resolvedUpi.payeeName ||
      'FlixVault Cinema'
    ).trim();

    const upiPaymentUri = buildUpiPaymentUri({
      pa: upiVpa,
      pn: upiPayeeName,
      am: payableAmount,
      cu: 'INR',
      tn: `FlixVault Order ${orderId}`,
      tr: orderId,
    });

    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

    const diagnostics = {
      uriScheme: 'upi://pay',
      maskedVpa: maskUpiVpa(upiVpa),
      exactAmount: payableAmount.toFixed(2),
      currency: 'INR',
      orderReference: orderId,
      transactionNote: `FlixVault Order ${orderId}`,
      uriSample: maskUpiUri(upiPaymentUri),
    };

    const orderData = {
      orderId,
      movieId: movie.id,
      movieTitle: movie.title,
      originalPrice: basePrice,
      payableAmount,
      expectedAmountPaise: Math.round(payableAmount * 100),
      currency: 'INR',
      status: 'pending' as const,
      telegramChannelId: movie.telegramChannelId || '',
      upiVpa,
      upiPayeeName,
      upiPaymentUri,
      selectedQrProvider: chosenOption?.provider || 'slice',
      selectedQrLabel: chosenOption?.label || 'Primary UPI QR',
      selectedQrImageUrl: chosenOption?.qrImageUrl || '',
      expiresAt,
      createdAt: new Date(),
    };

    if (dbStatus.connected) {
      await OrderModel.create(orderData);
    } else {
      memoryStore.orders.push(orderData);
    }

    res.status(201).json({
      success: true,
      order: {
        orderId,
        movieId: movie.id,
        movieTitle: movie.title,
        originalPrice: basePrice,
        payableAmount,
        currency: 'INR',
        status: 'pending',
        upiVpa,
        upiPayeeName,
        upiPaymentUri,
        selectedQrProvider: chosenOption?.provider || 'slice',
        selectedQrLabel: chosenOption?.label || 'Primary UPI QR',
        selectedQrImageUrl: chosenOption?.qrImageUrl || undefined,
        availableQrOptions: qrOptions,
        expiresAt: expiresAt.toISOString(),
        createdAt: orderData.createdAt.toISOString(),
        diagnostics,
      },
    });
  } catch (err: any) {
    console.error('Order creation error:', err);
    res.status(500).json({ error: 'Failed to generate payment order.' });
  }
});

// POST /api/orders/submit-utr: Instant manual 12-digit UTR verification & link unlock
publicRouter.post('/orders/submit-utr', async (req: Request, res: Response) => {
  try {
    const { orderId, utr, payerEmail, qrProvider } = req.body || {};

    if (!orderId || typeof orderId !== 'string') {
      res.status(400).json({ error: 'orderId is required.' });
      return;
    }

    const cleanUtr = String(utr || '').replace(/\s+/g, '').trim();
    if (!/^\d{12}$/.test(cleanUtr)) {
      res.status(400).json({
        error: 'Kripya sahi 12-digit UTR number dalein (12 digits required).',
      });
      return;
    }

    const dbStatus = getDBStatus();
    let order: any = null;
    if (dbStatus.connected) {
      order = await OrderModel.findOne({ orderId: orderId.trim() }).lean();
    } else {
      order = memoryStore.orders.find((o: any) => o.orderId === orderId.trim());
    }

    if (!order) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }

    // Prevent reusing the exact same UTR across different orders
    const allOrders = await getAllOrdersRecordList();
    const duplicateOrder = allOrders.find(
      (o: any) =>
        o.orderId !== order.orderId &&
        (o.matchedUtr === cleanUtr || o.userUtr === cleanUtr) &&
        (o.status === 'verified' || o.status === 'needs_review')
    );

    if (duplicateOrder) {
      res.status(409).json({
        error: 'Ye UTR number pehle se kisi order mein use ho chuka hai.',
      });
      return;
    }

    let movie: any = null;
    let settings: any = null;
    if (dbStatus.connected) {
      movie = await MovieModel.findOne({ id: order.movieId }).lean();
      settings = await StorefrontSettingsModel.findOne({ key: 'global' }).lean();
    } else {
      movie = memoryStore.movies.find((m: any) => m.id === order.movieId);
      settings = memoryStore.settings;
    }

    const inviteLink =
      order.telegramInviteLink || resolveTelegramInviteLink(movie, settings);

    const maskedUtr = `${cleanUtr.slice(0, 4)}****${cleanUtr.slice(-4)}`;
    const verifiedAt = new Date();

    const updated = await updateOrderRecord(order.orderId, {
      status: 'verified',
      matchedUtr: cleanUtr,
      userUtr: cleanUtr,
      maskedUtr,
      payerEmail: payerEmail ? String(payerEmail).trim() : order.payerEmail || '',
      selectedQrProvider: qrProvider || order.selectedQrProvider || 'slice',
      telegramInviteLink: inviteLink,
      verifiedAt,
      verificationSource: 'MANUAL_UTR',
      verificationReason: 'Verified via 12-digit UTR submission',
    });

    res.json({
      success: true,
      orderId: order.orderId,
      status: 'verified',
      message: inviteLink
        ? 'UTR verify ho gaya! Aapka Telegram channel link unlock ho gaya hai.'
        : 'UTR verify ho gaya! Order verified mark kar diya gaya hai.',
      telegramInviteLink: inviteLink || undefined,
      matchedUtr: cleanUtr,
      maskedUtr,
      verifiedAt: verifiedAt.toISOString(),
      order: {
        ...(updated || order),
        status: 'verified',
        matchedUtr: cleanUtr,
        maskedUtr,
        telegramInviteLink: inviteLink || undefined,
        verifiedAt: verifiedAt.toISOString(),
      },
    });
  } catch (err: any) {
    console.error('Submit UTR error:', err);
    res.status(500).json({ error: 'UTR verify karte waqt server error aaya.' });
  }
});

// POST /api/orders/recover: Recover order statuses & invite links for My Orders page
publicRouter.post('/orders/recover', async (req: Request, res: Response) => {
  try {
    const rawIds = Array.isArray(req.body?.orderIds) ? req.body.orderIds : [];
    const normalizedIds = rawIds
      .map((id: any) => String(id || '').trim().toUpperCase())
      .filter(Boolean)
      .slice(0, 50);

    if (normalizedIds.length === 0) {
      res.json({ success: true, orders: [] });
      return;
    }

    const allOrders = await getAllOrdersRecordList();
    const matched = allOrders
      .filter((o: any) => normalizedIds.includes(String(o.orderId || '').toUpperCase()))
      .map((o: any) => ({
        orderId: o.orderId,
        movieId: o.movieId,
        movieTitle: o.movieTitle,
        payableAmount: Number(o.payableAmount || 0),
        status: o.status,
        telegramInviteLink: o.telegramInviteLink || undefined,
        matchedUtr: o.matchedUtr || o.userUtr || undefined,
        maskedUtr:
          o.maskedUtr ||
          ((o.matchedUtr || o.userUtr)
            ? `${String(o.matchedUtr || o.userUtr).slice(0, 4)}****${String(
                o.matchedUtr || o.userUtr
              ).slice(-4)}`
            : undefined),
        verifiedAt: o.verifiedAt ? new Date(o.verifiedAt).toISOString() : undefined,
        createdAt: o.createdAt ? new Date(o.createdAt).toISOString() : new Date().toISOString(),
      }));

    res.json({ success: true, orders: matched });
  } catch (err: any) {
    console.error('Order recover error:', err);
    res.status(500).json({ error: 'Failed to recover orders.' });
  }
});

// POST /api/orders/lookup: Search orders by Order ID, 12-digit UTR, or email
publicRouter.post('/orders/lookup', async (req: Request, res: Response) => {
  try {
    const orderId = String(req.body?.orderId || '').trim().toUpperCase();
    const utr = String(req.body?.utr || '').replace(/\s+/g, '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();

    if (!orderId && !utr && !email) {
      res.status(400).json({ error: 'orderId, utr, ya email mein se kam se kam ek dein.' });
      return;
    }

    const allOrders = await getAllOrdersRecordList();
    const matched = allOrders
      .filter((o: any) => {
        if (orderId && String(o.orderId || '').toUpperCase() === orderId) return true;
        if (utr && (String(o.matchedUtr || '') === utr || String(o.userUtr || '') === utr)) {
          return true;
        }
        if (email && String(o.payerEmail || '').trim().toLowerCase() === email) return true;
        return false;
      })
      .map((o: any) => ({
        orderId: o.orderId,
        movieId: o.movieId,
        movieTitle: o.movieTitle,
        payableAmount: Number(o.payableAmount || 0),
        status: o.status,
        telegramInviteLink: o.telegramInviteLink || undefined,
        matchedUtr: o.matchedUtr || o.userUtr || undefined,
        maskedUtr:
          o.maskedUtr ||
          ((o.matchedUtr || o.userUtr)
            ? `${String(o.matchedUtr || o.userUtr).slice(0, 4)}****${String(
                o.matchedUtr || o.userUtr
              ).slice(-4)}`
            : undefined),
        verifiedAt: o.verifiedAt ? new Date(o.verifiedAt).toISOString() : undefined,
        createdAt: o.createdAt ? new Date(o.createdAt).toISOString() : new Date().toISOString(),
      }));

    res.json({ success: true, orders: matched });
  } catch (err: any) {
    console.error('Order lookup error:', err);
    res.status(500).json({ error: 'Failed to lookup orders.' });
  }
});

// GET /api/orders/:orderId: Fetch order status
publicRouter.get('/orders/:orderId', async (req: Request, res: Response) => {
  try {
    const { orderId } = req.params;
    const dbStatus = getDBStatus();
    let order: any = null;

    if (dbStatus.connected) {
      order = await OrderModel.findOne({ orderId }).lean();
    } else {
      order = memoryStore.orders.find((o: any) => o.orderId === orderId);
    }

    if (!order) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }

    let currentStatus = order.status;
    if (currentStatus === 'pending' && new Date() > new Date(order.expiresAt)) {
      currentStatus = 'expired';
      if (dbStatus.connected) {
        await OrderModel.updateOne({ orderId }, { $set: { status: 'expired' } });
      } else {
        order.status = 'expired';
      }
    }

    const rawUtr = order.matchedUtr || order.userUtr;

    res.json({
      orderId: order.orderId,
      movieId: order.movieId,
      movieTitle: order.movieTitle,
      payableAmount: order.payableAmount,
      currency: order.currency,
      status: currentStatus,
      telegramInviteLink:
        currentStatus === 'verified' ? order.telegramInviteLink || undefined : undefined,
      expiresAt: order.expiresAt,
      createdAt: order.createdAt,
      matchedUtr: rawUtr || undefined,
      maskedUtr:
        order.maskedUtr ||
        (rawUtr ? `${String(rawUtr).slice(0, 4)}****${String(rawUtr).slice(-4)}` : undefined),
      verifiedAt: order.verifiedAt,
      verificationReason: order.verificationReason,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve order status.' });
  }
});

// ============================================================================
// ADMIN AUTHENTICATION
// ============================================================================

publicRouter.post('/auth/login', loginRateLimiter, (req: Request, res: Response) => {
  const { accessCode } = req.body || {};

  if (!accessCode || typeof accessCode !== 'string') {
    res.status(400).json({ error: 'Access code is required.' });
    return;
  }

  const validCode = getAdminAccessCode();

  if (accessCode.trim() !== validCode.trim()) {
    res.status(401).json({
      error: 'Invalid access code. Please verify credentials.',
      code: 'INVALID_CREDENTIALS',
    });
    return;
  }

  const token = createSessionToken();
  setAdminSessionCookie(res, token, req);

  res.json({
    success: true,
    message: 'Admin authentication verified successfully.',
    token,
  });
});

publicRouter.post('/auth/logout', (req: Request, res: Response) => {
  clearAdminSessionCookie(res, req);
  res.json({ success: true, message: 'Logged out successfully.' });
});

publicRouter.get('/auth/me', (req: Request, res: Response) => {
  const token =
    req.cookies?.flixvault_admin_session ||
    req.headers.authorization?.replace(/^Bearer\s+/i, '');

  const isAuthenticated = !!token && verifySessionToken(token);

  res.json({
    authenticated: isAuthenticated,
    role: isAuthenticated ? 'admin' : 'visitor',
  });
});

// Public: Stream movie poster image directly from MongoDB GridFS
publicRouter.get('/movies/:id/poster', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const dbStatus = getDBStatus();
    let movie: any = null;

    if (dbStatus.connected) {
      movie = await MovieModel.findOne({ id }).lean();
    } else {
      movie = memoryStore.movies.find((m: any) => m.id === id);
    }

    if (!movie) {
      res.status(404).json({ error: 'Movie not found.' });
      return;
    }

    if (movie.posterStorageId) {
      const result = await getPosterStreamFromGridFS(movie.posterStorageId);
      if (!result) {
        res.status(404).json({ error: 'Poster image file not found in storage.' });
        return;
      }

      const { stream, file } = result;
      const etag = `"${file._id}-${file.uploadDate ? new Date(file.uploadDate).getTime() : '1'}"`;

      if (req.headers['if-none-match'] === etag) {
        res.status(304).end();
        return;
      }

      res.setHeader('Content-Type', file.contentType || 'image/jpeg');
      if (file.length) {
        res.setHeader('Content-Length', file.length);
      }
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=3600');

      stream.on('error', (err) => {
        console.error('Error streaming poster from GridFS:', err);
        if (!res.headersSent) {
          res.status(500).json({ error: 'Failed to stream poster image.' });
        }
      });

      stream.pipe(res);
      return;
    }

    if (movie.customPosterUrl && movie.customPosterUrl.startsWith('http')) {
      res.redirect(302, movie.customPosterUrl);
      return;
    }

    res.status(404).json({ error: 'No poster image configured for this movie.' });
  } catch (err: any) {
    console.error('Error retrieving movie poster:', err);
    res.status(500).json({ error: 'Internal server error retrieving poster.' });
  }
});

// Public: Stream poster image by raw GridFS fileId
const streamPosterHandler = async (req: Request, res: Response) => {
  try {
    const { fileId } = req.params;

    if (!fileId || !/^[0-9a-fA-F]{24}$/.test(fileId)) {
      res.status(400).json({
        error: 'Invalid poster reference ID format. Must be a 24-character hexadecimal ObjectId.',
      });
      return;
    }

    const result = await getPosterStreamFromGridFS(fileId);

    if (!result) {
      res.status(404).json({ error: 'Poster image file not found in storage.' });
      return;
    }

    const { stream, file } = result;
    const etag = `"${file._id}-${file.uploadDate ? new Date(file.uploadDate).getTime() : '1'}"`;

    if (req.headers['if-none-match'] === etag) {
      res.status(304).end();
      return;
    }

    res.setHeader('Content-Type', file.contentType || 'image/jpeg');
    if (file.length) {
      res.setHeader('Content-Length', file.length);
    }
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=3600');

    stream.on('error', (err) => {
      console.error('Error streaming poster by fileId from GridFS:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to stream poster image.' });
      }
    });

    stream.pipe(res);
  } catch (err: any) {
    console.error('Error in poster retrieval endpoint:', err);
    res.status(500).json({ error: 'Internal server error retrieving poster.' });
  }
};

publicRouter.get('/posters/:fileId', streamPosterHandler);
publicRouter.get('/images/posters/:fileId', streamPosterHandler);

// Protected Alias: Standalone Poster Upload directly to MongoDB GridFS
publicRouter.post(
  '/posters/upload',
  requireAdminAuth,
  (req: Request, res: Response, next) => {
    upload.single('poster')(req, res, (err: any) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          res.status(400).json({
            error: 'File size exceeds maximum limit of 5MB.',
            code: 'FILE_TOO_LARGE',
          });
          return;
        }
        res.status(400).json({ error: err.message || 'File upload failed.' });
        return;
      }
      next();
    });
  },
  async (req: Request, res: Response) => {
    try {
      const dbStatus = getDBStatus();

      if (!dbStatus.connected) {
        res.status(503).json({
          error: 'MongoDB connection required. Movie posters must be stored persistently in MongoDB GridFS.',
          code: 'DATABASE_DISCONNECTED',
        });
        return;
      }

      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'No poster image file provided in request.' });
        return;
      }

      const validation = validateImageBuffer(file.buffer, file.mimetype);
      if (!validation.valid) {
        res.status(400).json({ error: validation.error });
        return;
      }

      const result = await storePosterInGridFS({
        buffer: file.buffer,
        originalFilename: file.originalname,
        declaredContentType: file.mimetype,
      });

      res.status(201).json({
        success: true,
        fileId: result.fileId,
        posterUrl: result.posterUrl,
        contentType: result.contentType,
        size: result.size,
        filename: result.filename,
        message: 'Movie poster uploaded and stored in MongoDB GridFS successfully.',
      });
    } catch (err: any) {
      console.error('Error uploading poster to GridFS:', err);
      res.status(500).json({
        error: err.message || 'Failed to upload movie poster to MongoDB GridFS.',
      });
    }
  }
);

// Protected Alias: Attach poster to movie
publicRouter.post(
  '/movies/:id/poster',
  requireAdminAuth,
  (req: Request, res: Response, next) => {
    upload.single('poster')(req, res, (err: any) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          res.status(400).json({
            error: 'File size exceeds maximum limit of 5MB.',
            code: 'FILE_TOO_LARGE',
          });
          return;
        }
        res.status(400).json({ error: err.message || 'File upload failed.' });
        return;
      }
      next();
    });
  },
  async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const dbStatus = getDBStatus();

      if (!dbStatus.connected) {
        res.status(503).json({
          error: 'MongoDB connection required. Movie posters must be stored persistently in MongoDB GridFS.',
          code: 'DATABASE_DISCONNECTED',
        });
        return;
      }

      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'No poster image file provided.' });
        return;
      }

      const validation = validateImageBuffer(file.buffer, file.mimetype);
      if (!validation.valid) {
        res.status(400).json({ error: validation.error });
        return;
      }

      const movie = await MovieModel.findOne({ id });
      if (!movie) {
        res.status(404).json({ error: 'Movie not found.' });
        return;
      }

      if (movie.posterStorageId) {
        try {
          await deletePosterFromGridFS(movie.posterStorageId);
        } catch (oldErr) {
          console.warn('Could not delete prior poster from GridFS:', oldErr);
        }
      }

      const result = await storePosterInGridFS({
        buffer: file.buffer,
        originalFilename: file.originalname,
        declaredContentType: file.mimetype,
        movieId: id,
      });

      movie.posterStorageId = result.fileId;
      movie.customPosterUrl = result.posterUrl;
      movie.posterContentType = result.contentType;
      movie.posterSize = result.size;
      movie.posterUpdatedAt = new Date();
      await movie.save();

      res.status(200).json({
        success: true,
        movie,
        poster: result,
        message: 'Poster uploaded and linked to movie in MongoDB successfully.',
      });
    } catch (err: any) {
      console.error('Error linking poster to movie:', err);
      res.status(500).json({ error: 'Failed to upload and attach poster to movie.' });
    }
  }
);

// Protected Alias: Delete poster from movie
publicRouter.delete('/movies/:id/poster', requireAdminAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const dbStatus = getDBStatus();

    if (!dbStatus.connected) {
      res.status(503).json({
        error: 'MongoDB connection required to modify poster storage.',
        code: 'DATABASE_DISCONNECTED',
      });
      return;
    }

    const movie = await MovieModel.findOne({ id });
    if (!movie) {
      res.status(404).json({ error: 'Movie not found.' });
      return;
    }

    if (movie.posterStorageId) {
      await deletePosterFromGridFS(movie.posterStorageId);
    }

    movie.posterStorageId = '';
    movie.customPosterUrl = '';
    movie.posterContentType = '';
    movie.posterSize = 0;
    movie.posterUpdatedAt = undefined;
    await movie.save();

    res.json({
      success: true,
      movie,
      message: 'Movie poster removed successfully from MongoDB GridFS.',
    });
  } catch (err: any) {
    console.error('Error deleting movie poster:', err);
    res.status(500).json({ error: 'Failed to remove movie poster.' });
  }
});
