// Read/write URL hash parameters: #/?key=val&key2=val2
// Also handles #/login as a special case

export function getHashParams() {
  const hash = window.location.hash;
  const idx = hash.indexOf('?');
  if (idx === -1) return new URLSearchParams();
  return new URLSearchParams(hash.slice(idx + 1));
}

export function setHashParams(params) {
  const str = params.toString();
  window.location.hash = str ? '#/?' + str : '#/';
}

export function getHashParam(key, fallback = '') {
  return getHashParams().get(key) || fallback;
}

export function setHashParam(key, value) {
  const params = getHashParams();
  if (value === '' || value === null || value === undefined) {
    params.delete(key);
  } else {
    params.set(key, value);
  }
  setHashParams(params);
}

export function updateHashParams(updates) {
  const params = getHashParams();
  for (const [key, value] of Object.entries(updates)) {
    if (value === '' || value === null || value === undefined) {
      params.delete(key);
    } else {
      params.set(key, String(value));
    }
  }
  setHashParams(params);
}
