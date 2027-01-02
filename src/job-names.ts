// Bounds verified on the DS-780N with Document Capture Pro (issue #295).
// They are conservative interoperability limits, not proven protocol maxima.
export const MAX_JOBS = 30;
export const MAX_JOB_NAME_CODE_UNITS = 30;

/**
 * JavaScript string length counts UTF-16 code units, the unit used by JOBW
 * (two bytes per unit). Preserve the name verbatim; reject blank names,
 * controls, line separators and unpaired surrogates instead of truncating.
 */
export function isValidJobName(name: string): boolean {
  return (
    name.length <= MAX_JOB_NAME_CODE_UNITS &&
    name.trim().length > 0 &&
    !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(name)
  );
}
