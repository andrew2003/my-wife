/** The "Model and key" section of Settings: what is stored, the test call and the new key. */
import {
  GetSettingsResponseSchema,
  ListKeysResponseSchema,
  ListModelsResponseSchema,
  SETTINGS,
  TestKeyResponseSchema,
  type LlmKeyView,
} from "@my-wife/contracts";
import { localDayAndTime } from "./dashboard";
import { call, connectErrorKey, dataOf, errorCode, postKey } from "./onboarding-connect";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface ModelState {
  status: "loading" | "ready" | "error";
  /** The primary key, or null when none is stored. */
  key: LlmKeyView | null;
  models: string[];
  /** When the provider gave the list; null before any list. */
  fetchedAt: string | null;
  /** `calendar.time_zone`. */
  zone: string;
  /** The new key input is open. */
  editing: boolean;
  draft: string;
  /** A test or a save succeeded in this visit, and nothing failed since. */
  justTested: boolean;
  /** The list was fetched by a test or a save in this visit. */
  fresh: boolean;
  /** Locale key of the one alert line of the card. */
  alertKey: string | null;
  busy: "test" | "save" | null;
}

const UNREACHABLE_KEY = "settings.model.unreachable";

/** The line under a key whose last test was not a success. */
function resultKey(result: string | undefined): string | null {
  if (result === "refused") return connectErrorKey("ai.key_refused");
  return result === "unreachable" ? UNREACHABLE_KEY : null;
}

/** The day ("27/11") and time ("09:12") of an instant in the zone, and whether that is today. */
export function stampOf(iso: string, zone: string, now: Date) {
  const at = localDayAndTime(new Date(iso), zone);
  return {
    time: at.time,
    day: `${at.day.slice(8, 10)}/${at.day.slice(5, 7)}`,
    today: at.day === localDayAndTime(now, zone).day,
  };
}

/** Keys and models are required; a time zone that cannot be read is the registry default. */
async function read(doFetch: FetchLike) {
  const [keysReply, modelsReply, settingsReply] = await Promise.all([
    call(doFetch, "GET", "/api/keys"),
    call(doFetch, "GET", "/api/models"),
    call(doFetch, "GET", "/api/settings"),
  ]);
  const keys = dataOf(ListKeysResponseSchema, keysReply);
  const models = dataOf(ListModelsResponseSchema, modelsReply);
  if (!keys || !models) return null;
  const zone = dataOf(GetSettingsResponseSchema, settingsReply)?.values["calendar.time_zone"];
  return {
    key: keys.keys.find((key) => key.role === "primary") ?? null,
    models: models.models,
    fetchedAt: models.fetchedAt,
    zone: typeof zone === "string" ? zone : SETTINGS["calendar.time_zone"].default,
  };
}

export function createModelStore(
  onChange: (state: ModelState) => void,
  doFetch: FetchLike = fetch,
) {
  let state: ModelState = {
    status: "loading",
    key: null,
    models: [],
    fetchedAt: null,
    zone: SETTINGS["calendar.time_zone"].default,
    editing: false,
    draft: "",
    justTested: false,
    fresh: false,
    alertKey: null,
    busy: null,
  };
  const set = (patch: Partial<ModelState>) => {
    state = { ...state, ...patch };
    onChange(state);
  };

  const load = async () => {
    set({ status: "loading" });
    const found = await read(doFetch);
    if (!found) return set({ status: "error" });
    set({ ...found, status: "ready", alertKey: resultKey(found.key?.lastTest?.result) });
  };

  const save = async () => {
    const apiKey = state.draft;
    // The typed key leaves the state before it is sent.
    set({ busy: "save", draft: "", alertKey: null, justTested: false });
    const posted = await postKey(apiKey, doFetch);
    if (!posted.ok) {
      set({ alertKey: posted.errorKey });
    } else if (posted.data.key.valid) {
      const { key, models } = posted.data;
      set({ editing: false, justTested: true, fresh: true, key, models });
    } else {
      const result = posted.data.key.lastTest?.result;
      set({ alertKey: resultKey(result) ?? connectErrorKey("ai.key_refused") });
    }
    // What is on screen stays when this read fails.
    const found = await read(doFetch);
    set({ ...found, busy: null });
  };

  return {
    state: () => state,
    load,
    /** "Replace key" opens the input; "Save key" sends it, and an empty one only closes it. */
    keyButton: async () => {
      if (state.busy) return;
      if (!state.editing) return set({ editing: true });
      if (state.draft.trim() === "") return set({ editing: false, draft: "" });
      await save();
    },
    draft: (draft: string) => set({ draft }),
    test: async () => {
      if (state.busy || !state.key) return;
      set({ busy: "test" });
      const reply = await call(doFetch, "POST", "/api/keys/test");
      const data = dataOf(TestKeyResponseSchema, reply);
      if (data) {
        const { key, models, fetchedAt } = data;
        const alertKey = resultKey(key.lastTest?.result);
        const passed = alertKey === null;
        return set({
          busy: null,
          key,
          models,
          fetchedAt,
          alertKey,
          justTested: passed,
          fresh: passed || state.fresh,
        });
      }
      const code = errorCode(reply);
      set({ busy: null, justTested: false });
      if (code === "ai.key_not_found") return load();
      set({
        alertKey: code === "ai.secrets_unavailable" ? connectErrorKey(code) : UNREACHABLE_KEY,
      });
    },
  };
}
