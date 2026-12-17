export const MODEL_URL: string;
export const MODEL_SHA256: string;
export function fetchModel(options: {
  file: string;
  sha256?: string;
  url?: string;
  doFetch?: (url: string) => Promise<Response>;
}): Promise<void>;
