import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { config as loadDotenv } from 'dotenv';

export interface MainEnv {
  groqApiKey: string | null;
  groqModel: string | null;
  dbPathOverride: string | null;
  browserProfileDirOverride: string | null;
  facebookProfileDirOverride: string | null;
  instagramProfileDirOverride: string | null;
  redditProfileDirOverride: string | null;
}

/**
 * Load `.env` from the project root (development) or next to the executable
 * (packaged). Secrets stay in the main process; nothing here is exposed to
 * the renderer.
 */
export function loadEnv(candidates: string[]): MainEnv {
  for (const dir of candidates) {
    const file = resolve(dir, '.env');
    if (existsSync(file)) {
      loadDotenv({ path: file });
      break;
    }
  }
  const clean = (v: string | undefined): string | null => {
    const t = v?.trim();
    return t && t.length > 0 ? t : null;
  };
  return {
    groqApiKey: clean(process.env.GROQ_API_KEY),
    groqModel: clean(process.env.GROQ_MODEL),
    dbPathOverride: clean(process.env.LINKPROSPECT_DB_PATH),
    browserProfileDirOverride: clean(process.env.LINKPROSPECT_BROWSER_PROFILE_DIR),
    facebookProfileDirOverride: clean(process.env.LINKPROSPECT_FACEBOOK_PROFILE_DIR),
    instagramProfileDirOverride: clean(process.env.LINKPROSPECT_INSTAGRAM_PROFILE_DIR),
    redditProfileDirOverride: clean(process.env.LINKPROSPECT_REDDIT_PROFILE_DIR)
  };
}
