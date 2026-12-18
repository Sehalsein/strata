import { QueryClient, useMutation, type MutationFunction } from "@tanstack/react-query";
import { toast } from "sonner";
import { ApiError, errorMessage, isUnreachable } from "./api";
import type { LibraryFilters } from "./types";

/**
 * Shared TanStack Query client. Polling pages set `refetchInterval`; TanStack pauses it while
 * the tab is hidden, which is what the old hand-rolled hook did.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5_000,
      retry: (count, err) => {
        // Auth and "not found" answers won't change on retry.
        if (err instanceof ApiError && [400, 401, 403, 404, 409, 429].includes(err.status)) return false;
        // No answer at all: the server is restarting (an update, a settings change), which
        // takes longer than a couple of quick tries. Keep at it for about half a minute.
        if (isUnreachable(err)) return count < 6;
        return count < 2;
      },
      retryDelay: (count) => Math.min(1_000 * 2 ** count, 8_000),
      refetchOnWindowFocus: true,
    },
  },
});

/** Every cache key in one place so features can invalidate each other's data. */
export const queryKeys = {
  info: ["info"] as const,
  me: ["auth", "me"] as const,
  status: ["admin", "status"] as const,
  adoption: ["admin", "adoption"] as const,
  settings: ["admin", "settings"] as const,
  addons: ["admin", "addons"] as const,
  /** Home, Movies, Shows and Anime: their rows, in order. */
  pages: ["admin", "pages"] as const,
  /** Better Auth: the active household with members and invitations. */
  household: ["auth", "household"] as const,
  /** Households the account belongs to. */
  households: ["auth", "households"] as const,
  /** This account's sign-ins (devices). */
  sessions: ["auth", "sessions"] as const,
  /** Accounts signed in on this browser. */
  accounts: ["auth", "accounts"] as const,
  sessionToken: ["auth", "token"] as const,
  /** Every device in the household (its admins). */
  devices: ["admin", "devices"] as const,
  deviceCode: (code: string) => ["auth", "device", code] as const,
  playReports: ["admin", "play-reports"] as const,
  logs: (limit: number) => ["admin", "logs", limit] as const,
  files: (filters: LibraryFilters) => ["admin", "files", filters] as const,
  filesAll: ["admin", "files"] as const,
  tmdbSearch: (q: string, type: "movie" | "show") => ["admin", "tmdb", type, q] as const,
  anilistSearch: (q: string) => ["admin", "anilist", q] as const,
  torboxAccount: ["admin", "torbox", "account"] as const,
  updateStatus: ["admin", "update"] as const,
  fs: (path: string | undefined) => ["admin", "fs", path ?? ""] as const,
  catalogueAll: ["admin", "catalogue"] as const,
  catalogueSearch: (params: { q?: string; source?: string; kind?: string; page?: number }) => ["admin", "catalogue", "search", params] as const,
  catalogueTitle: (id: string) => ["admin", "catalogue", "title", id] as const,
  catalogueEpisodes: (seasonId: string) => ["admin", "catalogue", "episodes", seasonId] as const,
  catalogueGrouping: (id: string) => ["admin", "catalogue", "grouping", id] as const,
};

/**
 * useMutation with Strata's defaults: a toast on success (when `success` is given) and on error,
 * plus cache invalidation.
 */
export function useApiMutation<TVars = void, TData = unknown>(
  fn: MutationFunction<TData, TVars>,
  opts: {
    success?: string | ((data: TData, vars: TVars) => string);
    /** Leave errors to the caller (e.g. shown inline in a form). */
    silentError?: boolean;
    invalidate?: readonly (readonly unknown[])[];
    onSuccess?: (data: TData, vars: TVars) => void;
  } = {},
) {
  return useMutation<TData, unknown, TVars>({
    mutationFn: fn,
    onSuccess: async (data, vars) => {
      if (opts.success) toast.success(typeof opts.success === "function" ? opts.success(data, vars) : opts.success);
      opts.onSuccess?.(data, vars);
      await Promise.all((opts.invalidate ?? []).map((queryKey) => queryClient.invalidateQueries({ queryKey })));
    },
    onError: (err) => {
      if (!opts.silentError) toast.error(errorMessage(err));
    },
  });
}
