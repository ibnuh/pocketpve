/** Notification channels (`/api/alerts/channels`). See docs/app-api.md#notification-channels. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryFunctionContext, UseQueryResult } from "@tanstack/react-query";
import { app, request } from "./api.ts";
import { sameSession } from "./host-memory.ts";
import type { ChannelKind, LastResult, PublicChannel as Channel, PublicChannels as Channels } from "../../../server/src/alerts/channels/config.ts";

export type { Channel, ChannelKind, Channels, LastResult };

/** A secret edit: a string replaces it, null clears it, absent keeps it. */
export type SecretEdits = Record<string, string | null>;

export const channelKeys = { all: ["alerts", "channels"] as const };

export const channelsQuery = {
  queryKey: channelKeys.all,
  queryFn: ({ signal }: QueryFunctionContext) => app.get<Channels>("alerts/channels", signal),
};

export function useChannels(): UseQueryResult<Channels> {
  return useQuery({ ...channelsQuery, staleTime: 30_000, refetchInterval: 60_000 });
}

/** One write. Its answer is the new state of the screen, unless the app was locked or signed out
 *  meanwhile. A failed test changes the last-result lines too: `refetchOnError`. */
function useChannelsWrite<V, R>(mutationFn: (vars: V) => Promise<R>, view: (answer: R) => Channels, refetchOnError = false) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn,
    onMutate: sameSession,
    onSuccess: (r: R, _v: V, current) => current() && qc.setQueryData(channelKeys.all, view(r)),
    ...(refetchOnError ? { onError: () => void qc.invalidateQueries({ queryKey: channelKeys.all }) } : {}),
  });
}

const asIs = (d: Channels) => d;
const viewOf = (r: { view: Channels }) => r.view;

export const useUpdateChannel = () =>
  useChannelsWrite(({ kind, patch }: { kind: ChannelKind; patch: Record<string, unknown> }) => request<Channels>("PUT", `/api/alerts/channels/${kind}`, { body: patch }), asIs);

export const useRemoveChannel = () => useChannelsWrite((kind: ChannelKind) => request<Channels>("DELETE", `/api/alerts/channels/${kind}`), asIs);

export const useUpdateNotifySettings = () =>
  useChannelsWrite(
    (patch: { appUrl?: string; summary?: Partial<Pick<Channels["summary"], "enabled" | "time" | "channels">> }) =>
      request<Channels>("PUT", "/api/alerts/channels", { body: patch }),
    asIs,
  );

/** One attempt; the answer (or the error) says how it went. */
export const useTestChannel = () =>
  useChannelsWrite((kind: ChannelKind) => request<{ ok: true; view: Channels }>("POST", `/api/alerts/channels/${kind}/test`), viewOf, true);

export const useTestSummary = () =>
  useChannelsWrite(
    (_: void) => request<{ sent: ChannelKind[]; failed: { kind: ChannelKind; detail: string }[]; view: Channels }>("POST", "/api/alerts/summary/test"),
    viewOf,
    true,
  );

export const useUpdatePing = () =>
  useChannelsWrite((patch: { enabled?: boolean; lan?: boolean; url?: string | null }) => request<Channels>("PUT", "/api/alerts/ping", { body: patch }), asIs);

export const useTestPing = () => useChannelsWrite((_: void) => request<{ ok: true; view: Channels }>("POST", "/api/alerts/ping/test"), viewOf, true);
