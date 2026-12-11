/**
 * Task 248 A1: when Google's document scanner can't open (missing or
 * unsupported in Play services, camera blocked) the screen used to show
 * "Error" and close, so that phone could never scan a receipt. Now the alert
 * offers Pick from gallery / Try again / Cancel.
 */
import React from 'react';
import { act, create } from 'react-test-renderer';
import ReceiptCameraScreen from '../ReceiptCameraScreen';

jest.setTimeout(30000);

jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: { fetch: jest.fn(async () => ({ isConnected: true })) },
}));
jest.mock('@react-navigation/native', () => {
  const route = { params: { listId: 'list-1' } };
  const navigation = { goBack: jest.fn(), navigate: jest.fn(), replace: jest.fn() };
  return { useRoute: () => route, useNavigation: () => navigation };
});
jest.mock('../../../contexts/AlertContext', () => {
  const alert = { showAlert: jest.fn() };
  return { useAlert: () => alert };
});
jest.mock('../../../contexts/UserContext', () => {
  const user = { uid: 'user-1', familyGroupId: 'fam-1' };
  return { useUser: () => user };
});
jest.mock('../../../contexts/AdMobContext', () => {
  const ads = { shouldShowAds: false, showRewarded: jest.fn() };
  return { useAdMob: () => ads };
});
jest.mock('../../../contexts/RevenueCatContext', () => ({ useRevenueCat: () => ({ tier: 'premium' }) }));
jest.mock('../../../services/ReceiptCaptureModule', () => ({
  __esModule: true,
  default: { captureReceipt: jest.fn(), pickFromGallery: jest.fn() },
}));
jest.mock('../../../services/ReceiptOCRService', () => ({
  __esModule: true,
  default: {
    extractReceipt: jest.fn(async () => ({ success: true, receiptData: { lineItems: [], discounts: [] } })),
    listPatchFor: jest.fn(async () => ({})),
  },
}));
jest.mock('../../../services/ImageStorageManager', () => ({
  __esModule: true,
  default: { setListReceipt: jest.fn(async () => undefined), processUploadQueue: jest.fn(async () => undefined) },
}));
jest.mock('../../../services/CrashReporting', () => ({ __esModule: true, default: { recordError: jest.fn() } }));
jest.mock('../../../services/ShoppingListManager', () => ({
  __esModule: true,
  default: { getListById: jest.fn(async () => null), createListOptimistic: jest.fn() },
}));
jest.mock('../../../services/ocrHints', () => ({ buildOcrHints: jest.fn(async () => null) }));
jest.mock('../../../components/ReceiptPreviewOverlay', () => 'ReceiptPreviewOverlay');

const Capture = jest.requireMock('../../../services/ReceiptCaptureModule').default;
const OCR = jest.requireMock('../../../services/ReceiptOCRService').default;
const navigation = jest.requireMock('@react-navigation/native').useNavigation();
const { showAlert } = jest.requireMock('../../../contexts/AlertContext').useAlert();

const SCANNER_MISSING = {
  success: false, filePath: null, base64: null, cancelled: false,
  error: 'Feature not available in current Play services',
};
const PICKED = { success: true, filePath: '/cache/picked.jpg', base64: null, error: null, cancelled: false };

type Button = { text: string; style?: string; onPress?: () => void };
const lastButtons = (): Button[] => showAlert.mock.calls[showAlert.mock.calls.length - 1][2];
const press = async (text: string) => {
  const button = lastButtons().find(b => b.text === text);
  if (!button) throw new Error(`no "${text}" button in ${JSON.stringify(lastButtons())}`);
  await act(async () => { button.onPress?.(); });
};

let renderer: ReturnType<typeof create>;
const mount = async () => {
  await act(async () => { renderer = create(<ReceiptCameraScreen />); });
};

beforeEach(() => {
  jest.clearAllMocks();
  Capture.captureReceipt.mockResolvedValue(SCANNER_MISSING);
  Capture.pickFromGallery.mockResolvedValue(PICKED);
});
afterEach(() => { act(() => renderer?.unmount()); });

test('scanner missing: offers gallery, retry and cancel instead of closing the screen', async () => {
  await mount();
  expect(navigation.goBack).not.toHaveBeenCalled();
  expect(showAlert).toHaveBeenCalledTimes(1);
  expect(showAlert.mock.calls[0][1]).toContain('Feature not available in current Play services');
  expect(lastButtons().map(b => b.text)).toEqual(['Pick from gallery', 'Try again', 'Cancel']);
});

test('Pick from gallery reads the picked photo like a scan', async () => {
  await mount();
  await press('Pick from gallery');
  expect(Capture.pickFromGallery).toHaveBeenCalledTimes(1);
  const overlay = renderer.root.findByType('ReceiptPreviewOverlay' as any);
  expect(overlay.props.state).toBe('success');
  expect(OCR.extractReceipt).toHaveBeenCalledWith('/cache/picked.jpg', expect.anything(), null);
  expect(navigation.goBack).not.toHaveBeenCalled();
});

test('Try again opens the scanner again, and a working scan carries on', async () => {
  await mount();
  Capture.captureReceipt.mockResolvedValueOnce({ ...PICKED, filePath: '/cache/scan.jpg' });
  await press('Try again');
  expect(Capture.captureReceipt).toHaveBeenCalledTimes(2);
  expect(OCR.extractReceipt).toHaveBeenCalledWith('/cache/scan.jpg', expect.anything(), null);
});

test('Try again that fails again shows the same choices again', async () => {
  await mount();
  await press('Try again');
  expect(showAlert).toHaveBeenCalledTimes(2);
  expect(lastButtons().map(b => b.text)).toEqual(['Pick from gallery', 'Try again', 'Cancel']);
  expect(navigation.goBack).not.toHaveBeenCalled();
});

test('Cancel closes the screen', async () => {
  await mount();
  await press('Cancel');
  expect(navigation.goBack).toHaveBeenCalledTimes(1);
});

test('backing out of the gallery returns to the choices, not a blank screen', async () => {
  Capture.pickFromGallery.mockResolvedValueOnce({ success: false, filePath: null, base64: null, error: null, cancelled: true });
  await mount();
  await press('Pick from gallery');
  expect(showAlert).toHaveBeenCalledTimes(2);
  expect(lastButtons().map(b => b.text)).toContain('Pick from gallery');
  expect(navigation.goBack).not.toHaveBeenCalled();
});

test('a gallery error shows the error with the choices', async () => {
  Capture.pickFromGallery.mockResolvedValueOnce({ success: false, filePath: null, base64: null, error: 'Photo access denied', cancelled: false });
  await mount();
  await press('Pick from gallery');
  expect(showAlert.mock.calls[1][1]).toContain('Photo access denied');
  expect(lastButtons().map(b => b.text)).toContain('Try again');
});

test('the scanner throwing offers the same way out', async () => {
  Capture.captureReceipt.mockRejectedValueOnce(new Error('boom'));
  await mount();
  expect(navigation.goBack).not.toHaveBeenCalled();
  expect(lastButtons().map(b => b.text)).toEqual(['Pick from gallery', 'Try again', 'Cancel']);
});

test('closing the scanner without a photo still just closes the screen', async () => {
  Capture.captureReceipt.mockResolvedValueOnce({ success: false, filePath: null, base64: null, error: null, cancelled: true });
  await mount();
  expect(showAlert).not.toHaveBeenCalled();
  expect(navigation.goBack).toHaveBeenCalledTimes(1);
});
