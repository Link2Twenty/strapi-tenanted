import { isFetchError } from '@strapi/strapi/admin';

/**
 * What the plugin said about something that didn't work. Nothing if it didn't say anything, because all there
 * is then are technical words, such as "Failed to fetch" or "Internal Server Error".
 */
export const getErrorMessage = (reason: unknown): string | undefined =>
  isFetchError(reason) && reason.status !== undefined && reason.status < 500
    ? reason.message
    : undefined;
