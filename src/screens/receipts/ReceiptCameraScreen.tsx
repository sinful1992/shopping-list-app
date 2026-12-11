import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  StyleSheet,
  ActivityIndicator,
  Image,
  Text,
} from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { useAlert } from '../../contexts/AlertContext';
import { sanitizeError } from '../../utils/sanitize';
import { useRoute, useNavigation } from '@react-navigation/native';
import type { StackNavigationProp } from '@react-navigation/stack';
import type { RouteProp } from '@react-navigation/native';
import type { ListsStackParamList } from '../../types/navigation';
import ReceiptCaptureModule from '../../services/ReceiptCaptureModule';
import ReceiptOCRService from '../../services/ReceiptOCRService';
import ImageStorageManager from '../../services/ImageStorageManager';
import CrashReporting from '../../services/CrashReporting';
import ShoppingListManager from '../../services/ShoppingListManager';
import { useUser } from '../../contexts/UserContext';
import ReceiptPreviewOverlay from '../../components/ReceiptPreviewOverlay';
import { OCRResult } from '../../models/types';
import { useAdMob } from '../../contexts/AdMobContext';
import { useRevenueCat } from '../../contexts/RevenueCatContext';
import { formatDateLong } from '../../utils/date';
import { buildOcrHints } from '../../services/ocrHints';

const ReceiptCameraScreen = () => {
  const route = useRoute<RouteProp<ListsStackParamList, 'ReceiptCamera'>>();
  const navigation = useNavigation<StackNavigationProp<ListsStackParamList>>();
  const { showAlert } = useAlert();
  const { listId, autoAddAll, completeOnApply } = route.params;

  const { shouldShowAds, showRewarded } = useAdMob();
  const { tier } = useRevenueCat();
  const user = useUser();

  const [capturedImage, setCapturedImage] = useState<string | null>(null);
  const [ocrState, setOcrState] = useState<'idle' | 'loading' | 'success' | 'error'>('idle');
  const [ocrResult, setOcrResult] = useState<OCRResult | null>(null);
  const [ocrError, setOcrError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  const [adGatePassed, setAdGatePassed] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const confirmingRef = useRef(false);

  useEffect(() => {
    handleCapture();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Reset the gate each time a new image is captured so every retake requires a fresh ad.
  useEffect(() => {
    setAdGatePassed(false);
  }, [capturedImage]);

  // Ad gate: free users must earn a reward before OCR fires.
  useEffect(() => {
    if (adGatePassed || !capturedImage) return;
    if (tier !== 'free') {
      setAdGatePassed(true);
      return;
    }
    if (!shouldShowAds) {
      showAlert(
        'Upgrade Required',
        'Accept ads or upgrade to Premium to scan receipts.',
        [{ text: 'OK', onPress: () => navigation.goBack() }],
        { icon: 'warning' },
      );
      return;
    }
    const shown = showRewarded(
      () => { setAdGatePassed(true); },
      () => {
        showAlert(
          'Ad Skipped',
          'Watch the full ad to scan your receipt.',
          undefined,
          { icon: 'info' },
        );
      },
    );
    if (!shown) {
      showAlert(
        'Ad Not Ready',
        'Please wait a moment and try again.',
        undefined,
        { icon: 'info' },
      );
    }
  }, [adGatePassed, capturedImage, tier, shouldShowAds, showRewarded, showAlert, navigation]);

  // Auto-trigger OCR when a fresh image is set or when the user retries.
  // retryToken lets us re-run OCR on the same image (network blip recovery)
  // without forcing a rescan that would discard a good photo.
  useEffect(() => {
    if (!capturedImage || !adGatePassed) return;

    let mounted = true;
    const controller = new AbortController();
    abortRef.current = controller;

    setOcrState('loading');
    setOcrResult(null);
    setOcrError(null);

    // Quick-scan has no list yet, so nothing to hint with.
    (listId ? buildOcrHints(listId).catch(() => null) : Promise.resolve(null))
      .then((hints) => ReceiptOCRService.extractReceipt(capturedImage, controller.signal, hints))
      .then((result) => {
        if (!mounted) return;
        if (result.success && result.receiptData) {
          setOcrResult(result);
          setOcrState('success');
        } else {
          setOcrResult(result);
          setOcrError(result.error ?? 'Failed to parse receipt');
          setOcrState('error');
        }
      })
      .catch((e: any) => {
        if (!mounted) return;
        if (e.name === 'AbortError') return;
        setOcrError(e.message || 'Failed to process receipt');
        setOcrState('error');
      });

    return () => {
      mounted = false;
      controller.abort();
    };
  }, [capturedImage, retryToken, adGatePassed, listId]);

  /**
   * The receipt is read on the server, so with no connection a scan can only
   * fail — after the photo, and for a free user after the ad too. Checked
   * before either. An unknown connection state is let through.
   */
  const confirmOnline = async (): Promise<boolean> => {
    const state = await NetInfo.fetch().catch(() => null);
    if (state?.isConnected !== false) return true;
    showAlert(
      "You're offline",
      'Scanning reads the receipt on our server, so it needs an internet connection. Connect and try again.',
      undefined,
      { icon: 'warning' },
    );
    return false;
  };

  /**
   * The scanner can fail before any photo exists: Google's scanner missing or
   * unsupported on the phone, or the camera blocked. Closing the screen there
   * left no way to scan at all, so the user can pick a photo instead or retry.
   */
  const offerScanFallback = (message: string) => {
    showAlert(
      "Couldn't open the scanner",
      `${message}\n\nYou can pick a photo of the receipt from your gallery instead.`,
      [
        { text: 'Pick from gallery', onPress: () => { pickFallbackFromGallery(); } },
        { text: 'Try again', onPress: () => { handleCapture(); } },
        { text: 'Cancel', style: 'cancel', onPress: () => navigation.goBack() },
      ],
      { icon: 'warning' },
    );
  };

  const handleCapture = async () => {
    try {
      if (!(await confirmOnline())) {
        navigation.goBack();
        return;
      }
      const result = await ReceiptCaptureModule.captureReceipt();

      if (result.cancelled) {
        navigation.goBack();
        return;
      }

      if (!result.success || !result.filePath) {
        offerScanFallback(result.error || 'Failed to capture receipt');
        return;
      }

      setCapturedImage(result.filePath);
    } catch (error: any) {
      offerScanFallback(sanitizeError(error));
    }
  };

  /** Gallery pick from the scan-failed alert: no photo on screen yet, so a
   * cancel or an error goes back to the alert instead of a blank screen. */
  const pickFallbackFromGallery = async () => {
    try {
      const result = await ReceiptCaptureModule.pickFromGallery();
      if (result.cancelled) {
        offerScanFallback('No photo was picked.');
        return;
      }
      if (!result.success || !result.filePath) {
        offerScanFallback(result.error || 'Failed to pick image');
        return;
      }
      setCapturedImage(result.filePath);
    } catch (error: any) {
      offerScanFallback(sanitizeError(error));
    }
  };

  const handleConfirm = async () => {
    // A ref, not the state: a double tap lands both presses before the
    // re-render, and each would create its own quick-scan list. Skip then
    // discards only the one it was given, leaving the other empty on Home.
    if (!capturedImage || !ocrResult || confirmingRef.current) return;

    confirmingRef.current = true;
    setConfirming(true);
    try {
      if (!user || !user.familyGroupId) {
        throw new Error('User not authenticated');
      }

      // Quick-scan arrives without a listId; the list is only created here,
      // once the user confirms the scan, so a cancelled scan leaves no list.
      const existing = listId ? await ShoppingListManager.getListById(listId) : null;
      const targetListId = listId ?? (await ShoppingListManager.createListOptimistic(
        formatDateLong(new Date()),
        user.uid,
        user.familyGroupId,
        user,
      )).id;

      // The capture lives in this phone's cache; it is queued for upload so
      // the rest of the family can see it and it survives a reinstall. The
      // image it replaces is deleted only once the new one has uploaded.
      await ImageStorageManager.setListReceipt(
        targetListId,
        capturedImage,
        await ReceiptOCRService.listPatchFor(ocrResult, existing?.storeName),
      );
      ImageStorageManager.processUploadQueue()
        .catch(err => CrashReporting.recordError(err as Error, 'ReceiptCameraScreen receipt upload'));

      navigation.replace('ReceiptMatch', { listId: targetListId, autoAddAll, completeOnApply });
    } catch (error: any) {
      showAlert('Error', sanitizeError(error), undefined, { icon: 'error' });
    } finally {
      confirmingRef.current = false;
      setConfirming(false);
    }
  };

  const handleRetake = () => {
    abortRef.current?.abort();
    setCapturedImage(null);
    setOcrState('idle');
    setOcrResult(null);
    setOcrError(null);
    handleCapture();
  };

  const handleRetryOCR = () => {
    if (!capturedImage) return;
    setRetryToken(t => t + 1);
  };

  const handlePickGallery = async () => {
    try {
      if (!(await confirmOnline())) return;
      const result = await ReceiptCaptureModule.pickFromGallery();
      if (result.cancelled) return;

      if (!result.success || !result.filePath) {
        showAlert('Error', result.error || 'Failed to pick image', undefined, { icon: 'error' });
        return;
      }

      abortRef.current?.abort();
      setOcrState('idle');
      setOcrResult(null);
      setOcrError(null);
      setCapturedImage(result.filePath);
    } catch (error: any) {
      showAlert('Error', sanitizeError(error), undefined, { icon: 'error' });
    }
  };

  return (
    <View style={styles.container}>
      {capturedImage ? (
        <>
          <Image
            source={{ uri: capturedImage.startsWith('content://') ? capturedImage : `file://${capturedImage}` }}
            style={styles.preview}
            resizeMode="contain"
          />
          <ReceiptPreviewOverlay
            state={confirming ? 'loading' : ocrState}
            receiptData={ocrResult?.receiptData ?? null}
            totalAmount={ocrResult?.totalAmount}
            merchantName={ocrResult?.merchantName}
            purchaseDate={ocrResult?.purchaseDate}
            currency={ocrResult?.currency}
            error={ocrError}
            onConfirm={handleConfirm}
            onRetake={handleRetake}
            onRetryOCR={handleRetryOCR}
            onPickGallery={handlePickGallery}
          />
        </>
      ) : (
        <View style={styles.loadingContainer}>
          <ActivityIndicator size="large" color="#6EA8FE" />
          <Text style={styles.loadingText}>Opening camera...</Text>
        </View>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#000',
  },
  preview: {
    flex: 1,
    width: '100%',
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  loadingText: {
    color: '#fff',
    fontSize: 16,
    marginTop: 10,
  },
});

export default ReceiptCameraScreen;
