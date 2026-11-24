// Detect whether we're running in Firefox or Chrome/Chromium.
export const isFirefox = typeof browser !== 'undefined' &&
  typeof browser.runtime !== 'undefined' &&
  typeof chrome.debugger === 'undefined';
