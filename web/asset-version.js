const apiBase = (window.TONGCRAFT_API_BASE || "").replace(/\/+$/, "");
let versionPromise;

/** Prefix a relative API or asset path with the configured backend origin. */
export function apiUrl(path) {
  return /^[a-z][a-z0-9+.-]*:/i.test(path) ? path : `${apiBase}${path}`;
}

export function assetUrl(path, version) {
  const url = apiUrl(path);
  return version ? `${url}?v=${encodeURIComponent(version)}` : url;
}

/** Read the build-specific asset version once per page. */
export function loadAssetVersion() {
  versionPromise ??= fetch(apiUrl("/asset-version.json"), {
    cache: "no-store",
    credentials: "omit",
  })
    .then((response) => (response.ok ? response.json() : null))
    .then((data) => (typeof data?.id === "string" ? data.id : ""))
    .catch(() => "");
  return versionPromise;
}
