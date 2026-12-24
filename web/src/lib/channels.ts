/** Notification channels (`/api/alerts/channels`). See docs/app-api.md#notification-channels. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryFunctionContext, UseQueryResult } from "@tanstack/react-query";
import { app, request } from "./api.ts";
import { sameSession } from "./host-memory.ts";
import type { Severity } from "./alerts.ts";

export type ChannelKind = "ntfy" | "telegram" | "gotify" | "email" | "webhook";

export interface LastResult {
  at: number;
  ok: boolean;
  /** `HTTP 401`, `timeout`, `SMTP 535`, ... */
  detail?: string;
  test?: boolean;
}

/** What the server sends: public fields, and per secret only whether it is set. */
export interface Channel {
  kind: ChannelKind;
  name: string;
  enabled: boolean;
  minSeverity: Severity;
  sendResolved: boolean;
  /** Webhook: the URL is never sent back, only whether it is set, and its origin. */
  urlSet?: boolean;
  target?: string | null;
  /** ntfy: the topic is never sent back either. */
  topicSet?: boolean;
  secrets: Record<string, boolean>;
  /** Fields still needed (`topic`, `secrets.botToken`). */
  missing: string[];
  last: LastResult | null;
  [field: string]: unknown;
}

export interface Channels {
  appUrl: string;
  channels: Channel[];
  summary: { enabled: boolean; time: string; channels: ChannelKind[]; lastDate: string | null; last: LastResult | null };
  /** The outage ping. The URL is never sent back: only whether it is set, and its host. */
  ping: { enabled: boolean; lan: boolean; urlSet: boolean; target: string | null; last: LastResult | null };
}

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

export function useUpdateChannel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ kind, patch }: { kind: ChannelKind; patch: Record<string, unknown> }) => request<Channels>("PUT", `/api/alerts/channels/${kind}`, { body: patch }),
    onMutate: sameSession,
    onSuccess: (d, _v, current) => current() && qc.setQueryData(channelKeys.all, d),
  });
}

export function useRemoveChannel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (kind: ChannelKind) => request<Channels>("DELETE", `/api/alerts/channels/${kind}`),
    onMutate: sameSession,
    onSuccess: (d, _v, current) => current() && qc.setQueryData(channelKeys.all, d),
  });
}

export function useUpdateNotifySettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: { appUrl?: string; summary?: Partial<Pick<Channels["summary"], "enabled" | "time" | "channels">> }) =>
      request<Channels>("PUT", "/api/alerts/channels", { body: patch }),
    onMutate: sameSession,
    onSuccess: (d, _v, current) => current() && qc.setQueryData(channelKeys.all, d),
  });
}

/** One attempt; the answer (or the error) says how it went. Refreshes the last-result lines either way. */
export function useTestChannel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (kind: ChannelKind) => request<{ ok: true; view: Channels }>("POST", `/api/alerts/channels/${kind}/test`),
    onMutate: sameSession,
    onSuccess: (r, _v, current) => current() && qc.setQueryData(channelKeys.all, r.view),
    onError: () => void qc.invalidateQueries({ queryKey: channelKeys.all }),
  });
}

export function useTestSummary() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => request<{ sent: ChannelKind[]; failed: { kind: ChannelKind; detail: string }[]; view: Channels }>("POST", "/api/alerts/summary/test"),
    onMutate: sameSession,
    onSuccess: (r, _v, current) => current() && qc.setQueryData(channelKeys.all, r.view),
    onError: () => void qc.invalidateQueries({ queryKey: channelKeys.all }),
  });
}

export function useUpdatePing() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: { enabled?: boolean; lan?: boolean; url?: string | null }) => request<Channels>("PUT", "/api/alerts/ping", { body: patch }),
    onMutate: sameSession,
    onSuccess: (d, _v, current) => current() && qc.setQueryData(channelKeys.all, d),
  });
}

export function useTestPing() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => request<{ ok: true; view: Channels }>("POST", "/api/alerts/ping/test"),
    onMutate: sameSession,
    onSuccess: (r, _v, current) => current() && qc.setQueryData(channelKeys.all, r.view),
    onError: () => void qc.invalidateQueries({ queryKey: channelKeys.all }),
  });
}
