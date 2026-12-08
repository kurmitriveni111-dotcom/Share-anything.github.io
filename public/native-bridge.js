import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import QRCode from 'qrcode';

function safeFileName(name) {
  const clean = String(name || 'shared-file')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 180);
  return clean || 'shared-file';
}

async function blobToBase64(blob) {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const parts = [];
  const block = 0x8000;
  for (let i = 0; i < bytes.length; i += block) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + block)));
  }
  return btoa(parts.join(''));
}

window.SA_QR = {
  toDataURL(text) {
    return QRCode.toDataURL(String(text), {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 420,
      color: { dark: '#102019', light: '#ffffff' }
    });
  }
};

window.SA_NATIVE = {
  isNative: Capacitor.isNativePlatform(),
  platform: Capacitor.getPlatform(),
  async saveBlob(blob, filename) {
    if (!Capacitor.isNativePlatform()) throw new Error('Native file saving is available only in the Android app.');
    if (!(blob instanceof Blob)) throw new Error('Invalid file data.');
    if (blob.size > 50 * 1024 * 1024) {
      throw new Error('This file is larger than the Android share-export limit (50 MiB). It remains in the in-app library; use the SHARE ANYTHING website in your browser to download very large files.');
    }
    const name = safeFileName(filename);
    const result = await Filesystem.writeFile({
      path: `ShareAnything/${name}`,
      data: await blobToBase64(blob),
      directory: Directory.Cache,
      recursive: true
    });
    try {
      await Share.share({
        title: `SHARE ANYTHING — ${name}`,
        text: 'File received using SHARE ANYTHING. Choose a destination to save or share it.',
        url: result.uri,
        dialogTitle: 'Save or share received file'
      });
    } catch (error) {
      // The temporary export file remains in the app cache if the user cancels sharing.
      if (error?.message && !/cancel/i.test(error.message)) throw error;
    }
    return result;
  },
  async shareText(text) {
    if (Capacitor.isNativePlatform()) {
      return Share.share({ title: 'SHARE ANYTHING invitation', text: String(text), dialogTitle: 'Share room invitation' });
    }
    if (navigator.share) return navigator.share({ title: 'SHARE ANYTHING invitation', text: String(text) });
    throw new Error('Sharing is not supported on this browser.');
  }
};

if (Capacitor.isNativePlatform()) {
  App.addListener('backButton', ({ canGoBack }) => {
    const modal = document.querySelector('.modalback.show');
    if (modal) { modal.classList.remove('show'); return; }
    const sidebar = document.getElementById('sidebar');
    if (sidebar?.classList.contains('open')) { sidebar.classList.remove('open'); return; }
    const activePage = document.querySelector('.page.active');
    if (activePage && activePage.id !== 'page-overview') {
      document.querySelector('[data-page="overview"]')?.click();
      return;
    }
    if (canGoBack) window.history.back();
    else App.exitApp();
  });
}
