import { ApiError } from "./client";

/**
 * Map an `ApiError` code to its localized message. Unknown failures fall back
 * to `error.unknown`; every page uses this so the envelope handling stays
 * consistent.
 */
export function apiErrorMessage(
  cause: unknown,
  t: (key: string) => string,
  te: (key: string) => boolean,
): string {
  if (cause instanceof ApiError && te(`error.${cause.code}`)) {
    return t(`error.${cause.code}`);
  }
  return t("error.unknown");
}
