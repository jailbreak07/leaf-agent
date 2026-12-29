// Freeze one UTC instant before dispatch. Package versions, Cargo and the
// published manifest must agree even if compilation spans a minute boundary.
export function desktopBuildTime(date = new Date()) {
  const builtAt = date.toISOString();
  const compact = builtAt.slice(0, 16).replace(/\D/g, '');
  return {
    builtAt,
    buildSeq: Number(compact),
    macosBundleVersion: `${compact.slice(0, 8)}.${compact.slice(8)}`,
    env: {
      LEAF_DESKTOP_BUILT_AT: builtAt,
      LEAF_DESKTOP_BUILD_SEQ: compact,
    },
  };
}

export function isDesktopBuiltAt(value) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}
