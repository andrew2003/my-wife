"use client";

import { FeatureFlagSchema } from "@my-wife/contracts";
import { useState } from "react";
import type { AdminAction, AdminData, IncidentDraft } from "../lib/admin";
import { translate, type Locale } from "../lib/i18n";
import { ScreenState, stateKeys } from "./screen-state";
import { Button, Input, ScrollArea } from "./ui";

const ADMIN_STATE_KEYS = stateKeys("admin");

export type AdminStatus = "loading" | "ready" | "forbidden" | "error";

export interface AdminViewProps {
  locale: Locale;
  status: AdminStatus;
  data: AdminData | null;
  timeZone: string;
  busy: boolean;
  actionError: boolean;
  onRefresh: () => void;
  onAction: (action: AdminAction) => void;
  onDeclare: (draft: IncidentDraft) => void;
}

/** Presentational admin page: four sections, no personal content. */
export function AdminView(props: AdminViewProps) {
  const { locale, status, data, timeZone, busy } = props;
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  const tag = locale === "vi" ? "vi-VN" : "en-US";
  const when = (iso: string) =>
    new Intl.DateTimeFormat(tag, { dateStyle: "medium", timeStyle: "short", timeZone }).format(
      new Date(iso),
    );

  const [reason, setReason] = useState("");
  const [startsAt, setStartsAt] = useState("");
  const [flagUser, setFlagUser] = useState("");
  const [flag, setFlag] =
    useState<(typeof FeatureFlagSchema.options)[number]>("camera_supervision");
  const [sender, setSender] = useState({ senderKey: "", senderAddress: "", dkimDomain: "" });

  if (status === "loading")
    return <ScreenState locale={locale} kind="loading" keys={ADMIN_STATE_KEYS} />;
  if (status === "forbidden") return <p role="alert">{t("admin.forbidden")}</p>;
  if (status === "error" || !data) {
    return (
      <ScreenState locale={locale} kind="error" keys={ADMIN_STATE_KEYS} onRetry={props.onRefresh} />
    );
  }

  const scopeText = (scope: "all" | string[]) =>
    scope === "all" ? t("admin.scope.all") : scope.join(", ");

  return (
    <div className="admin-page">
      {props.actionError ? <p role="alert">{t("admin.error.action")}</p> : null}

      <section className="settings-card" aria-labelledby="admin-incidents">
        <h2 id="admin-incidents" className="settings-card-title">
          {t("admin.incidents.title")}
        </h2>
        <form
          className="admin-form"
          onSubmit={(e) => {
            e.preventDefault();
            props.onDeclare({
              startsAt: startsAt ? new Date(startsAt).toISOString() : new Date().toISOString(),
              endsAt: null,
              scope: "all",
              reason,
            });
            setReason("");
          }}
        >
          <Input
            id="admin-incident-start"
            label={t("admin.incidents.starts")}
            type="datetime-local"
            value={startsAt}
            onChange={(e) => setStartsAt(e.target.value)}
          />
          <Input
            id="admin-incident-reason"
            label={t("admin.incidents.reason")}
            value={reason}
            required
            onChange={(e) => setReason(e.target.value)}
          />
          <Button type="submit" variant="primary" disabled={busy || !reason.trim()}>
            {t("admin.incidents.declare")}
          </Button>
        </form>
        {data.incidents.length === 0 ? (
          <p className="settings-note">{t("admin.incidents.empty")}</p>
        ) : (
          <ScrollArea label={t("admin.incidents.title")} maxHeight="420px">
            <ul>
              {data.incidents.map((i) => (
                <li key={i.id} className="admin-item">
                  <strong>{t(`admin.incident.state.${i.state}`)}</strong> {when(i.startsAt)}
                  {i.endsAt ? ` - ${when(i.endsAt)}` : ""} ({scopeText(i.scope)})
                  <div>{i.reason}</div>
                  {i.state === "active" ? (
                    <Button
                      disabled={busy}
                      onClick={() => props.onAction({ kind: "end_incident", id: i.id })}
                    >
                      {t("admin.incidents.end")}
                    </Button>
                  ) : null}
                  {i.state === "active" || i.state === "ended" ? (
                    <Button
                      disabled={busy}
                      onClick={() => props.onAction({ kind: "cancel_incident", id: i.id })}
                    >
                      {t("admin.incidents.cancel")}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          </ScrollArea>
        )}
      </section>

      <section className="settings-card" aria-labelledby="admin-flags">
        <h2 id="admin-flags" className="settings-card-title">
          {t("admin.flags.title")}
        </h2>
        <p className="settings-note">{t("admin.flags.intro")}</p>
        <form className="admin-form" onSubmit={(e) => e.preventDefault()}>
          <Input
            id="admin-flag-user"
            label={t("admin.flags.user_id")}
            value={flagUser}
            onChange={(e) => setFlagUser(e.target.value)}
          />
          <label className="mw-field">
            {t("admin.flags.flag")}
            <select
              className="mw-select"
              value={flag}
              onChange={(e) => setFlag(FeatureFlagSchema.parse(e.target.value))}
            >
              {FeatureFlagSchema.options.map((f) => (
                <option key={f} value={f}>
                  {t(`admin.flag.${f}`)}
                </option>
              ))}
            </select>
          </label>
          {[true, false].map((enabled) => (
            <Button
              key={String(enabled)}
              disabled={busy || !flagUser.trim()}
              onClick={() =>
                props.onAction({ kind: "set_flag", userId: flagUser.trim(), flag, enabled })
              }
            >
              {t(enabled ? "admin.flags.enable" : "admin.flags.disable")}
            </Button>
          ))}
        </form>
      </section>

      <section className="settings-card" aria-labelledby="admin-sender-map">
        <h2 id="admin-sender-map" className="settings-card-title">
          {t("admin.sender_map.title")}
        </h2>
        <form
          className="admin-form"
          onSubmit={(e) => {
            e.preventDefault();
            props.onAction({ kind: "save_sender", entry: sender });
            setSender({ senderKey: "", senderAddress: "", dkimDomain: "" });
          }}
        >
          <Input
            id="admin-sender-key"
            label={t("admin.sender_map.key")}
            value={sender.senderKey}
            required
            onChange={(e) => setSender({ ...sender, senderKey: e.target.value })}
          />
          <Input
            id="admin-sender-address"
            label={t("admin.sender_map.address")}
            value={sender.senderAddress}
            required
            onChange={(e) => setSender({ ...sender, senderAddress: e.target.value })}
          />
          <Input
            id="admin-sender-domain"
            label={t("admin.sender_map.domain")}
            value={sender.dkimDomain}
            required
            onChange={(e) => setSender({ ...sender, dkimDomain: e.target.value })}
          />
          <Button type="submit" variant="primary" disabled={busy}>
            {t("admin.sender_map.save")}
          </Button>
        </form>
        {data.senderMap.length === 0 ? (
          <p className="settings-note">{t("admin.sender_map.empty")}</p>
        ) : (
          <ScrollArea label={t("admin.sender_map.title")} maxHeight="420px">
            <ul>
              {data.senderMap.map((s) => (
                <li key={s.senderKey} className="admin-item">
                  {s.senderKey}: {s.senderAddress} {"->"} {s.dkimDomain}
                  <Button
                    disabled={busy}
                    onClick={() =>
                      props.onAction({ kind: "remove_sender", senderKey: s.senderKey })
                    }
                  >
                    {t("admin.sender_map.remove")}
                  </Button>
                </li>
              ))}
            </ul>
          </ScrollArea>
        )}
      </section>

      <section className="settings-card" aria-labelledby="admin-audit">
        <h2 id="admin-audit" className="settings-card-title">
          {t("admin.audit.title")}
        </h2>
        <p className="settings-note">{t("admin.audit.intro")}</p>
        {data.audit.length === 0 ? (
          <p className="settings-note">{t("admin.audit.empty")}</p>
        ) : (
          <ScrollArea label={t("admin.audit.title")} maxHeight="420px">
            <ul>
              {data.audit.map((a) => (
                <li key={a.id} className="admin-item">
                  {when(a.at)} - {a.action}
                </li>
              ))}
            </ul>
          </ScrollArea>
        )}
      </section>
    </div>
  );
}
