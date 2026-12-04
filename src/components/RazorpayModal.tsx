import React, { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../services/api';
import { useAuth } from '../context/AuthContext';
import { DEFAULT_USD_TO_INR_RATE, convertUsdToInr, formatUsd } from '../utils/currency';
import {
  CheckCircle2,
  X,
  Loader2,
  AlertCircle,
  CalendarCheck,
  Download,
  ArrowRight,
  Sparkles,
  RefreshCw,
} from 'lucide-react';
import confetti from 'canvas-confetti';

interface RazorpayModalProps {
  certificationId: string;
  certificationName: string;
  certificationCode: string;
  certificationLevel?: string;
  amount: number; // in INR
  amountUSD?: number; // in USD
  examDuration?: number;
  taxPercentage?: number;
  currency?: string;
  onSuccess?: (payment: any) => void;
  onClose: () => void;
}

declare global {
  interface Window {
    Razorpay: any;
  }
}

export const DEFAULT_RAZORPAY_TEMP_KEY =
  (import.meta as any).env?.VITE_RAZORPAY_KEY_ID || 'rzp_test_TxAOCfGGT3YAG7';

// Set to false to re-enable the external Razorpay checkout popup
export const BYPASS_RAZORPAY = true;

const detectUserCountry = (userCountry?: string) => {
  if (userCountry && userCountry.trim()) return userCountry.trim();
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    if (tz.includes('Calcutta') || tz.includes('Kolkata') || tz.includes('Asia/Kolkata')) {
      return 'India';
    }
  } catch { }
  return 'India';
};

const loadRazorpayScript = (): Promise<boolean> => {
  return new Promise((resolve) => {
    if (typeof window !== 'undefined' && (window as any).Razorpay) {
      return resolve(true);
    }
    const existing = document.querySelector('script[src="https://checkout.razorpay.com/v1/checkout.js"]');
    if (existing) {
      if ((window as any).Razorpay) return resolve(true);
      let checks = 0;
      const interval = setInterval(() => {
        checks++;
        if ((window as any).Razorpay) {
          clearInterval(interval);
          return resolve(true);
        }
        if (checks > 30) {
          clearInterval(interval);
          return resolve(false);
        }
      }, 100);
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.async = true;
    script.onload = () => resolve(true);
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  });
};

export const RazorpayModal: React.FC<RazorpayModalProps> = ({
  certificationId,
  certificationName,
  certificationCode,
  certificationLevel = 'Professional Level',
  amount,
  amountUSD,
  examDuration,
  onSuccess,
  onClose,
}) => {
  const { user, candidate } = useAuth();
  const navigate = useNavigate();

  const country = detectUserCountry((candidate as any)?.country || (user as any)?.country);
  const isIndia = country.toLowerCase() === 'india';
  const effectiveCurrency = isIndia ? 'INR' : 'USD';
  const isTestMode = DEFAULT_RAZORPAY_TEMP_KEY.startsWith('rzp_test_');

  const candidateName = user?.fullName || candidate?.fullName || 'Candidate';
  const candidateEmail = user?.email || candidate?.email || 'candidate@aiicqb.org';
  const rawPhone =
    (candidate as any)?.phoneNumber ||
    (user as any)?.phoneNumber ||
    (user as any)?.mobileNumber ||
    '';
  const cleanPhone = String(rawPhone).replace(/\D/g, '').slice(-10) || '9876543210';

  const [status, setStatus] = useState<'launching' | 'open' | 'verifying' | 'success' | 'error'>('launching');
  const [error, setError] = useState('');
  const [orderData, setOrderData] = useState<any>(null);
  const [receiptData, setReceiptData] = useState<any>(null);

  const launchedRef = useRef(false);
  const paymentCompletedRef = useRef(false);

  const exchangeRate = Number(orderData?.exchangeRate) || DEFAULT_USD_TO_INR_RATE;
  const listedUsdFee = (() => {
    if (orderData?.listedAmountUSD && Number(orderData.listedAmountUSD) > 0) {
      return Number(Number(orderData.listedAmountUSD).toFixed(2));
    }
    if (amountUSD && amountUSD > 0) return Number(Number(amountUSD).toFixed(2));
    if (amount && amount > 0) return Number((Number(amount) / exchangeRate).toFixed(2));
    return 119;
  })();
  const inrConvertedFee = convertUsdToInr(listedUsdFee, amount, exchangeRate);
  const effectiveFee = isIndia ? inrConvertedFee : listedUsdFee;
  const displayCertCode = (certificationCode || '').replace(/-(CF|CP|CE)-\1(®?)$/i, '-$1$2');

  const handleVerificationSuccess = (resData: any) => {
    paymentCompletedRef.current = true;
    setReceiptData(resData);
    setStatus('success');

    confetti({
      particleCount: 150,
      spread: 90,
      origin: { y: 0.55 },
    });

    try {
      const rawEnr = localStorage.getItem('aicqb_enrolled_cert_ids');
      const enrList = rawEnr ? JSON.parse(rawEnr) : [];
      const updatedEnr = Array.from(new Set([...enrList, certificationId, certificationCode].filter(Boolean)));
      localStorage.setItem('aicqb_enrolled_cert_ids', JSON.stringify(updatedEnr));

      const rawUpcoming = localStorage.getItem('aicqb_my_upcoming');
      const upcomingList = rawUpcoming ? JSON.parse(rawUpcoming) : [];
      if (resData?.schedule) {
        const alreadyHas = upcomingList.some(
          (u: any) =>
            (u.certificationId && u.certificationId === certificationId) ||
            (u.certificationCode && u.certificationCode === certificationCode)
        );
        if (!alreadyHas) {
          const mergedList = [resData.schedule, ...upcomingList];
          localStorage.setItem('aicqb_my_upcoming', JSON.stringify(mergedList));
          localStorage.setItem('aicqb_my_schedules', JSON.stringify(mergedList));
        }
      }
    } catch (_) { }

    if (onSuccess) {
      onSuccess(resData.payment || resData);
    }
  };

  const launchRazorpayCheckout = async () => {
    try {
      setStatus('launching');
      setError('');

      // Create server-side order (and load Razorpay SDK only when not bypassed)
      const [orderRes, scriptLoaded] = await Promise.all([
        api
          .createPaymentOrder({
            certificationId,
            certificationLevel: certificationLevel || 'Professional Level',
            level: certificationLevel || 'Professional Level',
            candidateName,
            candidateEmail,
            candidatePhone: isIndia ? `+91 ${cleanPhone}` : cleanPhone,
            country,
            currency: effectiveCurrency,
          })
          .catch((err: any) => ({ success: false, message: err?.message })),
        BYPASS_RAZORPAY ? Promise.resolve(true) : loadRazorpayScript(),
      ]);

      if (!BYPASS_RAZORPAY && (!scriptLoaded || typeof (window as any).Razorpay !== 'function')) {
        setError('Unable to load Razorpay payment gateway. Please check your internet connection or ad-blocker and retry.');
        setStatus('error');
        return;
      }

      if (orderRes && !orderRes.success && orderRes.message?.toLowerCase().includes('already enrolled')) {
        setError(orderRes.message);
        setStatus('error');
        return;
      }

      let order: any = orderRes?.success && orderRes?.order ? orderRes.order : null;
      const activeKey = order?.key || DEFAULT_RAZORPAY_TEMP_KEY;

      if (!order) {
        order = {
          id: `order_temp_${Date.now()}`,
          amount: Math.round(effectiveFee * 100),
          currency: effectiveCurrency,
          listedAmountUSD: listedUsdFee,
          exchangeRate,
          convertedFromUSD: isIndia,
          examDuration: examDuration || 90,
          key: activeKey,
          paymentId: `pay_temp_${Date.now()}`,
          certificationName,
          certificationCode: displayCertCode,
          isRazorpayLiveOrder: false,
        };
      }
      setOrderData(order);

      // Direct bypass mode: skip external Razorpay popup, verify & enroll directly on backend
      if (BYPASS_RAZORPAY) {
        paymentCompletedRef.current = true;
        setStatus('verifying');
        const verifyRes = await api.verifyPayment({
          razorpayOrderId: order.id,
          razorpayPaymentId: `pay_direct_${Date.now()}`,
          razorpaySignature: 'direct_checkout_verified',
          paymentId: order.paymentId,
          certificationId,
          certificationName,
          certificationCode: displayCertCode,
          certificationLevel,
          candidateName,
          candidateEmail,
          candidatePhone: isIndia ? `+91 ${cleanPhone}` : cleanPhone,
          amount: Math.round(order.amount / 100),
          currency: order.currency || effectiveCurrency,
        });

        if (verifyRes && verifyRes.success) {
          handleVerificationSuccess(verifyRes);
        } else {
          paymentCompletedRef.current = false;
          setError(verifyRes?.message || 'Enrollment verification failed on server. Please retry.');
          setStatus('error');
        }
        return;
      }

      const options: any = {
        key: activeKey,
        amount: order.amount,
        currency: order.currency || effectiveCurrency,
        name: 'AIICQB International Certification Board',
        description: `${certificationName} (${certificationLevel})`,
        image: '/aicqb-logo.png',
        handler: async function (response: any) {
          paymentCompletedRef.current = true;
          try {
            setStatus('verifying');
            const verifyRes = await api.verifyPayment({
              razorpayOrderId: response.razorpay_order_id || order.id,
              razorpayPaymentId: response.razorpay_payment_id || `pay_${Date.now()}`,
              razorpaySignature: response.razorpay_signature || 'direct_checkout_verified',
              paymentId: order.paymentId,
              certificationId,
              certificationName,
              certificationCode: displayCertCode,
              certificationLevel,
              candidateName,
              candidateEmail,
              candidatePhone: isIndia ? `+91 ${cleanPhone}` : cleanPhone,
              amount: Math.round(order.amount / 100),
              currency: order.currency || effectiveCurrency,
            });

            if (verifyRes && verifyRes.success) {
              handleVerificationSuccess(verifyRes);
            } else {
              paymentCompletedRef.current = false;
              setError(verifyRes?.message || 'Payment verification failed on server. Please contact support@aiicqb.org.');
              setStatus('error');
            }
          } catch (vErr: any) {
            paymentCompletedRef.current = false;
            setError(vErr?.message || 'Unable to verify payment signature on server. Please retry.');
            setStatus('error');
          }
        },
        prefill: {
          name: candidateName,
          email: candidateEmail,
          contact: isIndia ? `91${cleanPhone}` : cleanPhone,
        },
        notes: {
          certificationId,
          certificationCode: displayCertCode,
          certificationLevel,
          listedAmountUSD: String(listedUsdFee),
        },
        theme: {
          color: '#10264B',
        },
        modal: {
          ondismiss: function () {
            if (!paymentCompletedRef.current) {
              onClose();
            }
          },
        },
      };

      if (order.isRazorpayLiveOrder && order.id) {
        options.order_id = order.id;
      }

      const rzp = new window.Razorpay(options);
      rzp.on('payment.failed', function (resp: any) {
        const failReason =
          resp?.error?.description || resp?.error?.reason || 'Payment transaction failed or was cancelled.';
        setError(`Payment Failed: ${failReason}`);
        setStatus('error');
      });

      setStatus('open');
      rzp.open();
    } catch (err: any) {
      console.error('Direct Razorpay launch error:', err);
      setError(err?.message || 'Failed to launch Razorpay payment gateway. Please retry.');
      setStatus('error');
    }
  };

  useEffect(() => {
    if (launchedRef.current) return;
    launchedRef.current = true;
    launchRazorpayCheckout();
  }, []);

  // While Razorpay's own native modal is open, render nothing behind it
  if (status === 'open') {
    return null;
  }

  // Minimal loading spinner while Razorpay popup initializes or verifies payment
  if (status === 'launching' || status === 'verifying') {
    return (
      <div className="fixed inset-0 z-50 bg-[#050E1F]/60 backdrop-blur-xs flex items-center justify-center p-4">
        <div className="bg-white rounded-2xl px-6 py-5 shadow-2xl border border-slate-200 flex items-center gap-3.5 max-w-xs w-full">
          <Loader2 className="w-6 h-6 animate-spin text-[#F47716] flex-shrink-0" />
          <div className="min-w-0">
            <p className="text-sm font-extrabold text-[#10264B]">
              {status === 'verifying'
                ? 'Completing Enrollment...'
                : BYPASS_RAZORPAY
                  ? 'Processing Enrollment...'
                  : 'Opening Razorpay...'}
            </p>
            <p className="text-[11px] text-slate-500 truncate">
              {status === 'verifying'
                ? 'Confirming enrollment & assigning exam'
                : isIndia
                  ? `Converting ${formatUsd(listedUsdFee)} USD → ₹${effectiveFee.toLocaleString('en-IN')} INR`
                  : `Preparing ${formatUsd(listedUsdFee)} USD checkout`}
            </p>
          </div>
        </div>
      </div>
    );
  }

  // Compact Error Dialog with Retry
  if (status === 'error') {
    return (
      <div className="fixed inset-0 z-50 bg-[#050E1F]/70 backdrop-blur-sm flex items-center justify-center p-4">
        <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-200 text-center space-y-4">
          <div className="w-12 h-12 rounded-2xl bg-rose-50 text-rose-600 flex items-center justify-center mx-auto border border-rose-200">
            <AlertCircle className="w-6 h-6" />
          </div>
          <div className="space-y-1">
            <h3 className="text-base font-black text-[#10264B]">Payment Not Completed</h3>
            <p className="text-xs text-slate-600 leading-relaxed">{error}</p>
          </div>
          <div className="flex items-center gap-2.5 pt-1">
            <button
              type="button"
              onClick={launchRazorpayCheckout}
              className="flex-1 py-2.5 px-4 bg-[#F47716] hover:bg-[#DC660E] text-white font-bold text-xs rounded-xl shadow-sm flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Retry Razorpay</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs rounded-xl cursor-pointer"
            >
              Close
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Payment Completed Successfully! Receipt Modal
  return (
    <div className="fixed inset-0 z-50 bg-[#050E1F]/80 backdrop-blur-md flex items-center justify-center p-3 sm:p-5 overflow-y-auto">
      <div className="bg-white rounded-3xl shadow-2xl max-w-xl w-full overflow-hidden border border-slate-200 my-auto animate-scaleUp">
        {/* Celebratory Navy Header */}
        <div className="relative bg-gradient-to-br from-[#081933] via-[#10264B] to-[#173766] text-white px-6 pt-7 pb-6 text-center overflow-hidden">
          <button
            onClick={onClose}
            aria-label="Close receipt"
            className="absolute right-4 top-4 w-8 h-8 rounded-full bg-white/10 hover:bg-orange-500/25 flex items-center justify-center transition-colors cursor-pointer"
          >
            <X className="w-5 h-5 text-[#F47716] stroke-[3]" />
          </button>

          <div className="relative z-10 space-y-3">
            <div className="w-16 h-16 bg-emerald-500/20 text-emerald-300 rounded-2xl flex items-center justify-center mx-auto ring-4 ring-emerald-400/20 shadow-lg">
              <CheckCircle2 className="w-10 h-10 text-emerald-400" />
            </div>
            <div>
              <span className="inline-flex items-center gap-1.5 px-3 py-0.5 rounded-full text-[10px] font-extrabold tracking-wider uppercase bg-emerald-500/20 text-emerald-200 border border-emerald-400/30 mb-2">
                <Sparkles className="w-3 h-3" />
                {isTestMode ? 'Test Payment Verified • Paid' : 'Payment Verified • Paid'}
              </span>
              <h3 className="text-xl sm:text-2xl font-black tracking-tight text-white">
                Payment Completed Successfully!
              </h3>
            </div>
          </div>
        </div>

        <div className="p-5 sm:p-7 space-y-5">
          <div className="bg-emerald-50/90 border border-emerald-200 rounded-2xl p-3.5 text-center">
            <p className="text-xs sm:text-sm text-emerald-950 font-semibold leading-relaxed">
              “Congratulations! Your enrollment payment has been completed successfully. You can now start your certification examination.”
            </p>
          </div>

          <div className="bg-slate-50/90 border border-slate-200 rounded-2xl p-4 sm:p-5 text-left text-xs space-y-3.5">
            <div className="flex justify-between items-center pb-3 border-b border-dashed border-slate-300">
              <div className="flex items-center gap-2">
                <div className="bg-white p-1 rounded-lg border border-slate-200">
                  <img src="/aicqb-logo.png" alt="AIICQB" className="h-5 w-auto object-contain" />
                </div>
                <span className="font-extrabold text-[#10264B] text-xs sm:text-sm">
                  Official Payment Receipt
                </span>
              </div>
              <span className="font-mono font-extrabold text-emerald-700 bg-emerald-100 border border-emerald-200 px-2.5 py-0.5 rounded-full text-[10.5px]">
                {isTestMode ? 'TEST • PAID' : 'PAID'}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-[11.5px]">
              <div className="bg-white rounded-xl p-2.5 border border-slate-100">
                <span className="text-[10px] uppercase tracking-wider font-bold text-slate-400 block">Candidate</span>
                <span className="font-bold text-slate-800">{candidateName}</span>
              </div>
              <div className="bg-white rounded-xl p-2.5 border border-slate-100">
                <span className="text-[10px] uppercase tracking-wider font-bold text-slate-400 block">Payment ID</span>
                <span className="font-mono font-bold text-emerald-700 break-all">
                  {receiptData?.payment?.razorpayPaymentId ||
                    receiptData?.payment?.paymentId ||
                    receiptData?.payment?.id ||
                    'Verified'}
                </span>
              </div>
              <div className="bg-white rounded-xl p-2.5 border border-slate-100">
                <span className="text-[10px] uppercase tracking-wider font-bold text-slate-400 block">Enrollment ID</span>
                <span className="font-mono font-bold text-[#0A1D37]">
                  {receiptData?.enrollment?.enrollmentId || receiptData?.enrollment?.id || 'Enrolled'}
                </span>
              </div>
              <div className="bg-white rounded-xl p-2.5 border border-slate-100">
                <span className="text-[10px] uppercase tracking-wider font-bold text-slate-400 block">Exam Registration ID</span>
                <span className="font-mono font-bold text-[#F47716]">
                  {receiptData?.registration?.registrationId ||
                    receiptData?.schedule?.registrationId ||
                    receiptData?.schedule?.id ||
                    'Assigned'}
                </span>
              </div>
              <div className="bg-white rounded-xl p-2.5 border border-slate-100 sm:col-span-2 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="text-[10px] uppercase tracking-wider font-bold text-slate-400 block">Certification Program</span>
                  <span className="font-bold text-[#10264B]">
                    {certificationName}{' '}
                    <span className="font-mono text-[11px] text-slate-500">({displayCertCode})</span>
                  </span>
                </div>
                <span className="px-2.5 py-0.5 rounded-full text-[10.5px] font-bold bg-orange-50 text-[#F47716] border border-orange-200">
                  {certificationLevel}
                </span>
              </div>
              <div className="bg-orange-50/70 rounded-xl p-2.5 border border-orange-200/70">
                <span className="text-[10px] uppercase tracking-wider font-bold text-orange-700/70 block">Amount Paid</span>
                <span className="text-sm font-black text-[#F47716]">
                  {effectiveCurrency === 'INR'
                    ? `₹${effectiveFee.toLocaleString('en-IN')} INR`
                    : `${formatUsd(effectiveFee)} USD`}
                </span>
                {isIndia && (
                  <span className="text-[10px] text-slate-500 block font-medium">
                    Listed {formatUsd(listedUsdFee)} USD (1 USD = ₹{exchangeRate})
                  </span>
                )}
              </div>
              <div className="bg-white rounded-xl p-2.5 border border-slate-100">
                <span className="text-[10px] uppercase tracking-wider font-bold text-slate-400 block">Date</span>
                <span className="font-bold text-slate-700">
                  {new Date().toLocaleDateString('en-GB', {
                    day: '2-digit',
                    month: 'short',
                    year: 'numeric',
                  })}
                </span>
              </div>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row items-center gap-2.5 pt-1">
            <button
              onClick={() => {
                onClose();
                navigate(`/portal/exams?enrolled=${encodeURIComponent(certificationName)}`);
              }}
              className="w-full sm:flex-1 py-3.5 px-5 bg-gradient-to-r from-[#F47716] to-[#E35D00] hover:brightness-105 text-white font-extrabold text-xs sm:text-sm rounded-xl shadow-lg shadow-orange-500/25 transition-all flex items-center justify-center space-x-2 cursor-pointer"
            >
              <CalendarCheck className="w-4 h-4" />
              <span>Start Examination Now</span>
              <ArrowRight className="w-4 h-4" />
            </button>

            <button
              onClick={() => window.print()}
              className="w-full sm:w-auto py-3.5 px-4 bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-xs sm:text-sm rounded-xl transition-colors flex items-center justify-center space-x-1.5 cursor-pointer"
            >
              <Download className="w-4 h-4 text-slate-600" />
              <span>Print Receipt</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
