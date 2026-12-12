import React, { useState, useEffect, useMemo } from 'react';
import {
  X,
  QrCode,
  Copy,
  Check,
  Loader2,
  ExternalLink,
  ChevronDown,
  ChevronUp,
  Code2,
  AlertCircle,
  Send,
  Clock,
  Download,
  HelpCircle,
  KeyRound,
  Package,
  Headphones,
} from 'lucide-react';
import QRCode from 'qrcode';
import { Movie, UpiPaymentOrder, UpiQrOption, UserOrderRecord } from '../types';
import { api } from '../services/api';

interface PurchaseModalProps {
  movie: Movie | null;
  onClose: () => void;
  onOpenMyOrders?: () => void;
  onOpenSupport?: () => void;
  supportUrl?: string;
}

const VERIFY_MAX_SECONDS = 300;
const RECOVERY_STORAGE_KEY = 'flixvault_my_orders';

function saveOrderToLocalStorage(order: UpiPaymentOrder) {
  try {
    const raw = localStorage.getItem(RECOVERY_STORAGE_KEY);
    const existing: UserOrderRecord[] = raw ? JSON.parse(raw) : [];

    const record: UserOrderRecord = {
      orderId: order.orderId,
      movieId: order.movieId,
      movieTitle: order.movieTitle,
      payableAmount: order.payableAmount,
      status: order.status,
      telegramInviteLink: order.telegramInviteLink,
      matchedUtr: order.matchedUtr,
      maskedUtr: order.maskedUtr,
      verifiedAt: order.verifiedAt,
      createdAt: order.createdAt,
      savedAt: Date.now(),
    };

    const filtered = existing.filter((o) => o.orderId !== order.orderId);
    const updated = [record, ...filtered].slice(0, 20);

    localStorage.setItem(RECOVERY_STORAGE_KEY, JSON.stringify(updated));
  } catch (e) {
    console.warn('[localStorage] Failed to save order:', e);
  }
}

function buildUpiUriForOption(
  option: UpiQrOption,
  order: UpiPaymentOrder
): string {
  const pa = encodeURIComponent(order.payableAmount.toFixed(2));
  const pn = encodeURIComponent(option.payeeName || order.upiPayeeName || 'FlixVault');
  const tr = encodeURIComponent(order.orderId);
  const tn = encodeURIComponent(`Order ${order.orderId}`);
  return `upi://pay?pa=${encodeURIComponent(option.upiVpa)}&pn=${pn}&am=${pa}&cu=INR&tr=${tr}&tn=${tn}`;
}

export const PurchaseModal: React.FC<PurchaseModalProps> = ({
  movie,
  onClose,
  onOpenMyOrders,
  onOpenSupport,
  supportUrl = 'https://t.me/Owner_helpbot',
}) => {
  const [order, setOrder] = useState<UpiPaymentOrder | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedVpa, setCopiedVpa] = useState(false);
  const [copiedAmount, setCopiedAmount] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [showHowToBuy, setShowHowToBuy] = useState(true);
  const [secondsElapsed, setSecondsElapsed] = useState(0);
  const [qrHint, setQrHint] = useState<string | null>(null);

  // Multiple QR options state
  const [selectedQrId, setSelectedQrId] = useState<string | null>(null);
  const [limitNotice, setLimitNotice] = useState<string | null>(null);

  // Manual UTR submission state
  const [utrInput, setUtrInput] = useState('');
  const [payerEmailInput, setPayerEmailInput] = useState('');
  const [submittingUtr, setSubmittingUtr] = useState(false);
  const [utrMessage, setUtrMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(
    null
  );

  // Compute available QR options with automatic fallback if a QR has limitReached
  const qrOptionsList = useMemo<UpiQrOption[]>(() => {
    if (!order) return [];
    if (Array.isArray(order.availableQrOptions) && order.availableQrOptions.length > 0) {
      return [...order.availableQrOptions].sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
    }
    return [
      {
        id: 'default-primary',
        provider: 'slice',
        label: order.selectedQrLabel || 'Primary UPI QR',
        upiVpa: order.upiVpa,
        payeeName: order.upiPayeeName,
        qrImageUrl: order.selectedQrImageUrl,
        isActive: true,
        limitReached: false,
        priority: 1,
      },
    ];
  }, [order]);

  const activeQrOption = useMemo<UpiQrOption | null>(() => {
    if (qrOptionsList.length === 0) return null;
    const found = qrOptionsList.find((q) => q.id === selectedQrId);
    if (found && found.isActive && !found.limitReached) {
      return found;
    }
    const usable = qrOptionsList.find((q) => q.isActive && !q.limitReached);
    return usable || found || qrOptionsList[0];
  }, [qrOptionsList, selectedQrId]);

  const activePaymentUri = useMemo(() => {
    if (!order) return '';
    if (!activeQrOption) return order.upiPaymentUri;
    if (
      activeQrOption.upiVpa === order.upiVpa &&
      (activeQrOption.payeeName || order.upiPayeeName) === order.upiPayeeName
    ) {
      return order.upiPaymentUri;
    }
    return buildUpiUriForOption(activeQrOption, order);
  }, [order, activeQrOption]);

  const activeVpa = activeQrOption?.upiVpa || order?.upiVpa || '';
  const activePayee = activeQrOption?.payeeName || order?.upiPayeeName || 'FlixVault';

  // Initial order creation
  useEffect(() => {
    let isMounted = true;

    async function initOrder() {
      if (!movie) {
        setOrder(null);
        setQrDataUrl(null);
        setError(null);
        setSelectedQrId(null);
        setLimitNotice(null);
        setUtrInput('');
        setUtrMessage(null);
        return;
      }

      setLoading(true);
      setError(null);
      setLimitNotice(null);
      setUtrMessage(null);

      try {
        const res = await api.createUpiOrder(movie.id);
        if (!isMounted) return;

        const createdOrder = res.order;
        setOrder(createdOrder);
        saveOrderToLocalStorage(createdOrder);

        const options = Array.isArray(createdOrder.availableQrOptions)
          ? [...createdOrder.availableQrOptions].sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
          : [];

        const limitedOption = options.find((q) => q.limitReached);
        const firstUsable = options.find((q) => q.isActive && !q.limitReached) || options[0];

        if (limitedOption && firstUsable && limitedOption.id !== firstUsable.id) {
          setLimitNotice(
            `${limitedOption.label} par limit laga hua tha, isliye automatically ${firstUsable.label} select kiya gaya hai.`
          );
        }

        setSelectedQrId(firstUsable ? firstUsable.id : null);
        setLoading(false);
      } catch (err: any) {
        if (isMounted) {
          setError(err.message || 'Failed to generate UPI payment order.');
          setLoading(false);
        }
      }
    }

    initOrder();

    return () => {
      isMounted = false;
    };
  }, [movie]);

  // Render QR whenever activeQrOption or order changes
  useEffect(() => {
    let cancelled = false;

    async function renderQr() {
      if (!order) {
        setQrDataUrl(null);
        return;
      }

      if (activeQrOption?.qrImageUrl) {
        setQrDataUrl(activeQrOption.qrImageUrl);
        return;
      }

      const uriToEncode = activePaymentUri || order.upiPaymentUri;
      if (!uriToEncode) return;

      try {
        const qrUrl = await QRCode.toDataURL(uriToEncode, {
          width: 320,
          margin: 4,
          color: { dark: '#000000', light: '#ffffff' },
          errorCorrectionLevel: 'M',
        });
        if (!cancelled) {
          setQrDataUrl(qrUrl);
        }
      } catch {
        if (!cancelled) {
          setQrDataUrl(null);
        }
      }
    }

    renderQr();

    return () => {
      cancelled = true;
    };
  }, [order, activeQrOption, activePaymentUri]);

  // Auto-poll order status every 8 seconds (fallback if IMAP verifies externally)
  useEffect(() => {
    if (!order || order.status === 'verified' || order.status === 'expired') return;

    const orderId = order.orderId;

    const interval = setInterval(async () => {
      try {
        const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}`);
        if (!res.ok) return;
        const updated = await res.json();

        if (updated.status !== order.status || updated.telegramInviteLink !== order.telegramInviteLink) {
          setOrder(updated);
          saveOrderToLocalStorage(updated);
        }
      } catch {
        // Silent fail
      }
    }, 8000);

    return () => clearInterval(interval);
  }, [order]);

  // Live verification timer
  useEffect(() => {
    if (!order || order.status !== 'pending') return;

    const startTime = new Date(order.createdAt || Date.now()).getTime();

    const tick = () => {
      const elapsed = Math.floor((Date.now() - startTime) / 1000);
      setSecondsElapsed(Math.max(0, elapsed));
    };

    tick();
    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [order]);

  // ESC handler
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    if (movie) window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [movie, onClose]);

  if (!movie) return null;

  const handleSelectQrOption = (option: UpiQrOption) => {
    if (!option.isActive || option.limitReached) {
      setLimitNotice(
        `${option.label} filhaal limit/unavailable mark hai. Kripya doosra QR chunein.`
      );
      return;
    }
    setLimitNotice(null);
    setSelectedQrId(option.id);
  };

  const handleCopyVpa = () => {
    if (activeVpa) {
      navigator.clipboard.writeText(activeVpa);
      setCopiedVpa(true);
      setTimeout(() => setCopiedVpa(false), 2000);
    }
  };

  const handleCopyAmount = () => {
    if (order?.payableAmount) {
      navigator.clipboard.writeText(order.payableAmount.toFixed(2));
      setCopiedAmount(true);
      setTimeout(() => setCopiedAmount(false), 2000);
    }
  };

  const handleDownloadQr = () => {
    if (!qrDataUrl || !order) return;
    try {
      const link = document.createElement('a');
      link.href = qrDataUrl;
      const providerSlug = (activeQrOption?.provider || 'UPI').toUpperCase();
      link.download = `FlixVault-${order.orderId}-${providerSlug}-QR.png`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setQrHint('✅ QR code download ho gaya! Ab UPI app se gallery mein jaake scan karo.');
      setTimeout(() => setQrHint(null), 5000);
    } catch {
      setQrHint('QR download nahi ho paya. Screenshot lekar bhi use kar sakte hain.');
      setTimeout(() => setQrHint(null), 5000);
    }
  };

  const handleSubmitUtr = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!order) return;

    const cleanedUtr = utrInput.trim().replace(/\s+/g, '');
    if (!/^\d{12}$/.test(cleanedUtr)) {
      setUtrMessage({
        type: 'error',
        text: 'Kripya sahi 12-digit UTR / Ref ID dalein (sirf 12 numbers).',
      });
      return;
    }

    setSubmittingUtr(true);
    setUtrMessage(null);

    try {
      const resp = await api.submitOrderUtr({
        orderId: order.orderId,
        utr: cleanedUtr,
        payerEmail: payerEmailInput.trim() || undefined,
        qrProvider: activeQrOption?.provider,
      });

      if (resp.success && (resp.status === 'verified' || resp.telegramInviteLink || resp.order)) {
        const updatedOrder: UpiPaymentOrder = resp.order
          ? {
              ...resp.order,
              status: resp.status === 'verified' ? 'verified' : resp.order.status,
              telegramInviteLink: resp.telegramInviteLink || resp.order.telegramInviteLink,
              matchedUtr: resp.matchedUtr || cleanedUtr,
            }
          : {
              ...order,
              status: 'verified',
              telegramInviteLink: resp.telegramInviteLink || order.telegramInviteLink,
              matchedUtr: resp.matchedUtr || cleanedUtr,
              verifiedAt: resp.verifiedAt || new Date().toISOString(),
            };

        setOrder(updatedOrder);
        saveOrderToLocalStorage(updatedOrder);
        setUtrMessage({
          type: 'success',
          text: resp.message || 'UTR verify ho gaya! Aapka Telegram link neeche unlock hai.',
        });
      } else {
        setUtrMessage({
          type: 'error',
          text: resp.message || 'UTR verify nahi ho paya. Kripya UTR check karein ya Support se sampark karein.',
        });
      }
    } catch (err: any) {
      setUtrMessage({
        type: 'error',
        text: err.message || 'UTR submit karne mein error aaya.',
      });
    } finally {
      setSubmittingUtr(false);
    }
  };

  const handleSupportClick = () => {
    if (onOpenSupport) {
      onOpenSupport();
    } else if (supportUrl) {
      window.open(supportUrl, '_blank', 'noopener,noreferrer');
    }
  };

  const remaining = Math.max(0, VERIFY_MAX_SECONDS - secondsElapsed);
  const mm = Math.floor(remaining / 60);
  const ss = String(remaining % 60).padStart(2, '0');
  const isTimedOut = remaining === 0;

  const getTimerMessage = () => {
    if (secondsElapsed < 15) {
      return '💡 Payment ke baad neeche 12-digit UTR daal kar instant link le sakte hain, ya auto-check ka wait karein.';
    }
    if (secondsElapsed < 60) {
      return '🔍 Payment verify ho raha hai. Instant link ke liye apni 12-digit UTR ID neeche submit karein.';
    }
    if (secondsElapsed < 150) {
      return '⏳ Payment kar liya ho to UTR number daal kar turant unlock karein.';
    }
    if (secondsElapsed < 240) {
      return '🔔 Agar UTR submit kar diya hai to link turant yahin ya My Orders mein mil jayega.';
    }
    if (secondsElapsed < 300) {
      return '⏱️ Almost done! Koi dikkat aaye to Support Team se turant baat karein.';
    }
    return '✋ Agar payment ho chuka hai to apna UTR submit karein ya Support Team (@Owner_helpbot) se sampark karein.';
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/85 backdrop-blur-md animate-in fade-in duration-200">
      <div
        className="relative w-full max-w-lg bg-[#0e0a19] border-t sm:border border-purple-900/70 rounded-t-3xl sm:rounded-3xl p-5 sm:p-7 shadow-2xl shadow-purple-950/90 text-left max-h-[92vh] overflow-y-auto"
        role="dialog"
        aria-modal="true"
      >
        <button
          onClick={onClose}
          className="absolute top-4 right-4 p-2 text-zinc-400 hover:text-white rounded-full bg-zinc-900/70 hover:bg-zinc-800 transition-colors cursor-pointer"
          aria-label="Close modal"
        >
          <X className="w-5 h-5" />
        </button>

        {/* Top Title + Quick Help / My Orders */}
        <div className="flex items-start justify-between gap-3 pr-8 mb-3">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-purple-600 to-violet-800 flex items-center justify-center shadow-md text-white shrink-0">
              <QrCode className="w-4 h-4" />
            </div>
            <div>
              <span className="text-[10px] uppercase font-mono tracking-wider text-purple-400 font-semibold block">
                UPI Pay-Per-Movie Checkout
              </span>
              <h2 className="text-lg sm:text-xl font-bold text-white font-['Outfit']">
                {order?.status === 'verified' ? 'Purchase Complete' : 'Scan UPI QR to Buy'}
              </h2>
            </div>
          </div>
        </div>

        {/* Quick Action Bar: How to Buy, My Orders, Support */}
        <div className="flex flex-wrap items-center gap-2 mb-4">
          <button
            type="button"
            onClick={() => setShowHowToBuy((prev) => !prev)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-purple-950/60 hover:bg-purple-900/60 border border-purple-800/50 text-[11px] text-purple-200 font-medium cursor-pointer transition-colors"
          >
            <HelpCircle className="w-3.5 h-3.5 text-purple-300" />
            <span>Buy Kaise Karein?</span>
          </button>

          {onOpenMyOrders && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenMyOrders();
              }}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-indigo-950/50 hover:bg-indigo-900/50 border border-indigo-800/50 text-[11px] text-indigo-200 font-medium cursor-pointer transition-colors"
            >
              <Package className="w-3.5 h-3.5 text-indigo-300" />
              <span>My Orders</span>
            </button>
          )}

          <button
            type="button"
            onClick={handleSupportClick}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-950/50 hover:bg-emerald-900/50 border border-emerald-800/50 text-[11px] text-emerald-200 font-medium cursor-pointer transition-colors"
          >
            <Headphones className="w-3.5 h-3.5 text-emerald-300" />
            <span>Support Team</span>
          </button>
        </div>

        {/* How to Buy Guide Box */}
        {showHowToBuy && (
          <div className="mb-4 p-3 rounded-xl bg-purple-950/30 border border-purple-800/40 text-[11px] text-zinc-200 space-y-1.5">
            <div className="font-semibold text-purple-300 flex items-center justify-between">
              <span>📖 Buy Kaise Karein (3 Simple Steps)</span>
              <button
                type="button"
                onClick={() => setShowHowToBuy(false)}
                className="text-[10px] text-zinc-400 hover:text-white cursor-pointer"
              >
                Hide
              </button>
            </div>
            <ol className="list-decimal list-inside space-y-1 text-zinc-300 leading-relaxed">
              <li>
                <strong>QR Scan / Pay:</strong> Neeche Slice, FamPay ya BHIM QR chunein (agar ek QR pe limit aaye to doosra QR use karein) aur exact amount pay karein.
              </li>
              <li>
                <strong>12-Digit UTR Dalein:</strong> Payment ke baad UPI app se <strong>12-digit UTR / Ref No.</strong> copy karke neeche box mein paste karein.
              </li>
              <li>
                <strong>Instant Link:</strong> Submit dabate hi Telegram link yahin mil jayega — baad mein dekhne ke liye <strong>My Orders</strong> check karein.
              </li>
            </ol>
          </div>
        )}

        {loading && (
          <div className="py-16 text-center space-y-3">
            <Loader2 className="w-8 h-8 text-purple-500 animate-spin mx-auto" />
            <p className="text-xs text-zinc-300 font-mono">
              Generating unique UPI payment order on backend...
            </p>
          </div>
        )}

        {error && (
          <div className="p-4 rounded-xl bg-rose-950/40 border border-rose-800/60 text-xs text-rose-300 space-y-2 mb-4">
            <div className="flex items-center gap-2 font-semibold text-rose-200">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>Checkout Configuration Error</span>
            </div>
            <p className="leading-relaxed">{error}</p>
            <div className="pt-1 flex items-center gap-2">
              <button
                onClick={onClose}
                className="px-3 py-1.5 bg-rose-900/60 hover:bg-rose-800 text-white rounded-lg text-xs cursor-pointer"
              >
                Close
              </button>
              <button
                type="button"
                onClick={handleSupportClick}
                className="px-3 py-1.5 bg-emerald-900/60 hover:bg-emerald-800 text-emerald-100 rounded-lg text-xs cursor-pointer"
              >
                Contact Support
              </button>
            </div>
          </div>
        )}

        {order && !loading && (
          <div className="space-y-4">
            {/* VERIFIED STATE */}
            {order.status === 'verified' && order.telegramInviteLink && (
              <div className="p-4 rounded-xl bg-gradient-to-br from-emerald-950/60 to-purple-950/40 border-2 border-emerald-600/70 space-y-3">
                <div className="flex items-center gap-2 text-emerald-300 font-bold text-base">
                  <Check className="w-5 h-5" />
                  <span>Payment Verified! Link Ready</span>
                </div>

                <p className="text-xs text-emerald-200/90 leading-relaxed">
                  Thank you! Aapka order <strong className="text-white">{order.orderId}</strong> (
                  <strong className="text-white">₹{order.payableAmount.toFixed(2)}</strong>) verify ho chuka hai.
                  Neeche button dabakar Telegram channel join karein.
                </p>

                <a
                  href={order.telegramInviteLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-full py-3 px-4 rounded-xl bg-gradient-to-r from-emerald-600 to-emerald-700 hover:from-emerald-500 hover:to-emerald-600 text-white font-bold text-sm shadow-lg shadow-emerald-950 transition-all flex items-center justify-center gap-2"
                >
                  <Send className="w-4 h-4" />
                  <span>Join Telegram VIP Channel</span>
                  <ExternalLink className="w-4 h-4" />
                </a>

                <p className="text-[10px] text-emerald-300/70 text-center">
                  ⚠️ One-time link — Do not share. Baad mein dekhne ke liye My Orders open karein.
                </p>
              </div>
            )}

            {/* PENDING / UNVERIFIED STATE */}
            {order.status !== 'verified' && (
              <>
                <div className="p-3 rounded-xl bg-[#130d22] border border-purple-950/60 flex items-center justify-between text-xs">
                  <div className="min-w-0 pr-2">
                    <div className="font-bold text-white truncate font-['Outfit'] text-sm">
                      {order.movieTitle}
                    </div>
                    <div className="text-[10px] text-zinc-400 font-mono">
                      Order ID: <span className="text-purple-300 font-semibold">{order.orderId}</span>
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <span className="text-[10px] text-zinc-500 block uppercase font-mono">Status</span>
                    <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-amber-950/60 border border-amber-800/50 text-amber-300 font-semibold">
                      {order.status === 'needs_review' ? 'Under Review' : 'Awaiting Payment'}
                    </span>
                  </div>
                </div>

                {/* MULTIPLE QR SELECTOR (Slice / FamPay / BHIM) */}
                {qrOptionsList.length > 0 && (
                  <div className="p-3 rounded-xl bg-[#120c21] border border-purple-900/50 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-semibold text-purple-200">
                        QR Option Chunein (Limit aaye to agla QR try karein)
                      </span>
                      <span className="text-[10px] font-mono text-zinc-400">
                        {qrOptionsList.filter((q) => q.isActive && !q.limitReached).length} Active
                      </span>
                    </div>

                    <div className="grid grid-cols-3 gap-2">
                      {qrOptionsList.map((option) => {
                        const isSelected = activeQrOption?.id === option.id;
                        const isBlocked = !option.isActive || !!option.limitReached;

                        return (
                          <button
                            key={option.id}
                            type="button"
                            onClick={() => handleSelectQrOption(option)}
                            disabled={isBlocked}
                            className={`p-2 rounded-xl border text-left transition-all cursor-pointer ${
                              isSelected && !isBlocked
                                ? 'bg-purple-700/40 border-purple-400 text-white shadow-md shadow-purple-950/80'
                                : isBlocked
                                ? 'bg-zinc-900/50 border-rose-900/50 text-zinc-500 opacity-65 cursor-not-allowed'
                                : 'bg-[#18102d] border-purple-900/50 text-zinc-300 hover:border-purple-600/60'
                            }`}
                          >
                            <div className="text-xs font-bold truncate">
                              {option.label || option.provider.toUpperCase()}
                            </div>
                            <div className="text-[10px] font-mono truncate mt-0.5">
                              {option.limitReached
                                ? 'Limit Reached'
                                : !option.isActive
                                ? 'Inactive'
                                : 'Available'}
                            </div>
                          </button>
                        );
                      })}
                    </div>

                    {limitNotice && (
                      <div className="p-2 rounded-lg bg-amber-950/50 border border-amber-800/50 text-[11px] text-amber-200">
                        {limitNotice}
                      </div>
                    )}
                  </div>
                )}

                {/* QR & AMOUNT CARD */}
                <div className="p-4 rounded-2xl bg-gradient-to-b from-[#160f29] to-[#0c0816] border border-purple-900/50 flex flex-col items-center text-center">
                  {qrDataUrl && (
                    <div className="p-4 bg-white rounded-2xl shadow-xl shadow-purple-950/80 mb-3 border border-purple-300/40 flex flex-col items-center">
                      <img
                        src={qrDataUrl}
                        alt={`${activeQrOption?.label || 'UPI'} QR Code for ${order.movieTitle}`}
                        className="w-48 h-48 sm:w-52 sm:h-52 object-contain"
                      />
                      <div className="text-[10px] text-zinc-700 font-semibold mt-1">
                        {activeQrOption?.label || 'UPI QR'} · {activePayee}
                      </div>
                    </div>
                  )}

                  <div className="space-y-0.5 mb-2">
                    <span className="text-[11px] text-zinc-400 block font-medium">
                      Exact Amount to Pay
                    </span>
                    <div className="flex items-center justify-center gap-2">
                      <span className="text-3xl sm:text-4xl font-extrabold text-white font-['Outfit'] tabular-nums tracking-tight">
                        ₹{order.payableAmount.toFixed(2)}
                      </span>
                      <button
                        type="button"
                        onClick={handleCopyAmount}
                        className="p-1.5 rounded-lg text-zinc-400 hover:text-white bg-[#1f1538] hover:bg-purple-950 transition-colors cursor-pointer"
                        aria-label="Copy amount"
                      >
                        {copiedAmount ? (
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 p-2 rounded-lg bg-[#0e0919] border border-purple-950/70 text-xs text-zinc-300 mb-3 max-w-full">
                    <span className="text-zinc-500 font-mono text-[11px] shrink-0">UPI ID:</span>
                    <span className="font-mono text-purple-300 font-semibold truncate">
                      {activeVpa}
                    </span>
                    <button
                      type="button"
                      onClick={handleCopyVpa}
                      className="p-1 rounded text-zinc-400 hover:text-white transition-colors cursor-pointer shrink-0"
                      aria-label="Copy UPI ID"
                    >
                      {copiedVpa ? (
                        <Check className="w-3.5 h-3.5 text-emerald-400" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>

                  {/* Download QR Button */}
                  <div className="w-full">
                    <button
                      type="button"
                      onClick={handleDownloadQr}
                      className="w-full min-h-[44px] py-2.5 px-4 rounded-xl bg-gradient-to-r from-purple-600 to-violet-700 hover:from-purple-500 hover:to-violet-600 text-white font-bold text-xs sm:text-sm shadow-md shadow-purple-950 transition-all flex items-center justify-center gap-2 cursor-pointer active:scale-[0.98]"
                    >
                      <Download className="w-4 h-4" />
                      <span>Download QR Code</span>
                    </button>
                  </div>

                  {qrHint && (
                    <div className="w-full mt-2 p-2.5 rounded-lg bg-emerald-950/50 border border-emerald-800/60 text-[11px] text-emerald-200 text-left leading-relaxed">
                      {qrHint}
                    </div>
                  )}

                  {/* MANUAL 12-DIGIT UTR FORM FOR INSTANT LINK */}
                  <form
                    onSubmit={handleSubmitUtr}
                    className="w-full mt-4 p-3.5 rounded-xl bg-[#140d26] border border-purple-700/60 text-left space-y-2.5"
                  >
                    <div className="flex items-center gap-1.5 text-xs font-bold text-purple-200">
                      <KeyRound className="w-4 h-4 text-purple-400" />
                      <span>Payment Kar Liya? 12-Digit UTR Daal Kar Link Lein</span>
                    </div>

                    <p className="text-[11px] text-zinc-400 leading-relaxed">
                      UPI app ki transaction history se 12-digit UTR / Ref No. enter karein. Link turant unlock hoga.
                    </p>

                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={12}
                      value={utrInput}
                      onChange={(e) => setUtrInput(e.target.value.replace(/[^\d]/g, ''))}
                      placeholder="12-digit UTR number dalein (e.g. 412345678901)"
                      className="w-full px-3 py-2.5 rounded-xl bg-[#0a0613] border border-purple-800/60 focus:border-purple-400 focus:outline-none text-xs sm:text-sm font-mono text-white placeholder:text-zinc-600"
                    />

                    <input
                      type="email"
                      value={payerEmailInput}
                      onChange={(e) => setPayerEmailInput(e.target.value)}
                      placeholder="Email (optional — My Orders recovery ke liye)"
                      className="w-full px-3 py-2 rounded-xl bg-[#0a0613] border border-purple-900/50 focus:border-purple-500 focus:outline-none text-xs text-white placeholder:text-zinc-600"
                    />

                    <button
                      type="submit"
                      disabled={submittingUtr || utrInput.trim().length !== 12}
                      className="w-full min-h-[44px] py-2.5 px-4 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-700 hover:from-emerald-500 hover:to-teal-600 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold text-xs sm:text-sm shadow-md shadow-emerald-950/60 transition-all flex items-center justify-center gap-2 cursor-pointer"
                    >
                      {submittingUtr ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span>Verifying UTR...</span>
                        </>
                      ) : (
                        <>
                          <Check className="w-4 h-4" />
                          <span>Verify UTR &amp; Get Link</span>
                        </>
                      )}
                    </button>

                    {utrMessage && (
                      <div
                        className={`p-2.5 rounded-lg text-[11px] leading-relaxed border ${
                          utrMessage.type === 'success'
                            ? 'bg-emerald-950/50 border-emerald-700/60 text-emerald-200'
                            : 'bg-rose-950/50 border-rose-700/60 text-rose-200'
                        }`}
                      >
                        {utrMessage.text}
                      </div>
                    )}
                  </form>

                  {/* LIVE VERIFICATION TIMER — 5 minutes */}
                  <div
                    className={`w-full mt-3 p-3.5 rounded-xl border space-y-2 transition-all ${
                      isTimedOut
                        ? 'bg-gradient-to-r from-amber-950/60 to-rose-950/40 border-amber-700/60'
                        : 'bg-gradient-to-r from-purple-950/60 to-indigo-950/40 border-purple-800/50'
                    }`}
                  >
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-purple-300 font-semibold flex items-center gap-1.5">
                        {!isTimedOut ? (
                          <>
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            <span>Verifying Payment</span>
                          </>
                        ) : (
                          <>
                            <Clock className="w-3.5 h-3.5 text-amber-400" />
                            <span className="text-amber-300">Still Verifying</span>
                          </>
                        )}
                      </span>
                      <span
                        className={`font-mono font-bold tabular-nums ${
                          isTimedOut ? 'text-amber-300' : 'text-purple-200'
                        }`}
                      >
                        {isTimedOut ? 'Just a moment...' : `${mm}:${ss}`}
                      </span>
                    </div>
                    <p className="text-[11px] text-zinc-300 leading-relaxed text-left">
                      {getTimerMessage()}
                    </p>
                    <div className="pt-1 flex flex-wrap items-center gap-3">
                      <button
                        type="button"
                        onClick={handleSupportClick}
                        className="inline-flex items-center gap-1 text-[11px] text-emerald-400 hover:text-emerald-300 font-medium cursor-pointer"
                      >
                        <Send className="w-3 h-3" />
                        <span>Support Team (@Owner_helpbot)</span>
                      </button>
                    </div>
                  </div>
                </div>

                {/* Diagnostics */}
                <div className="rounded-xl border border-purple-950/60 bg-[#100b1e] overflow-hidden text-xs">
                  <button
                    type="button"
                    onClick={() => setShowDiagnostics((prev) => !prev)}
                    className="w-full p-3 flex items-center justify-between text-zinc-300 hover:text-white transition-colors cursor-pointer"
                  >
                    <div className="flex items-center gap-2 text-[11px] font-mono text-purple-300">
                      <Code2 className="w-3.5 h-3.5" />
                      <span>UPI Payment Diagnostics</span>
                    </div>
                    {showDiagnostics ? (
                      <ChevronUp className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5" />
                    )}
                  </button>

                  {showDiagnostics && (
                    <div className="p-3 pt-0 border-t border-purple-950/40 space-y-2.5 text-[11px]">
                      <div className="p-2 rounded bg-black/60 border border-purple-950 text-zinc-300 font-mono text-[10px] break-all">
                        {activePaymentUri}
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}

            {order.status === 'verified' && !order.telegramInviteLink && (
              <div className="p-4 rounded-xl bg-purple-950/40 border border-purple-800/60 text-center space-y-2">
                <Check className="w-8 h-8 text-emerald-400 mx-auto" />
                <p className="text-sm font-semibold text-white">Payment Verified!</p>
                <p className="text-xs text-zinc-400">
                  Your Telegram link is being generated. Please wait a moment or check My Orders.
                </p>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
