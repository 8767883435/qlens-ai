const KEY = "qlens_token";
export const getToken = () => localStorage.getItem(KEY);
export const setToken = (t) => (t ? localStorage.setItem(KEY, t) : localStorage.removeItem(KEY));

export async function api(path, { method = "GET", body, formData } = {}) {
  const headers = {};
  if (body && !formData) headers["Content-Type"] = "application/json";
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers,
      body: formData ? formData : body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error("Cannot reach the server. Check that the backend is running.");
  }
  if (res.status === 401 && token) {
    setToken(null);
    window.dispatchEvent(new Event("qlens-signout"));
  }
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    try {
      const d = await res.json();
      msg = typeof d.detail === "string" ? d.detail : Array.isArray(d.detail) ? d.detail.map((e) => e.msg).join(". ") : msg;
    } catch { /* keep default */ }
    throw new Error(msg);
  }
  return res.json();
}

export async function fetchBlobUrl(path) {
  const res = await fetch(`/api${path}`, { headers: { Authorization: `Bearer ${getToken()}` } });
  if (!res.ok) {
    let msg = "Failed to generate or load file.";
    try {
      const d = await res.json();
      if (typeof d.detail === "string") msg = d.detail;
    } catch { /* ignore */ }
    throw new Error(msg);
  }
  return URL.createObjectURL(await res.blob());
}

export async function download(path, filename) {
  const url = await fetchBlobUrl(path);
  const a = Object.assign(document.createElement("a"), { href: url, download: filename });
  a.click();
  URL.revokeObjectURL(url);
}
