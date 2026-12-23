import { randomBytes } from 'node:crypto';

// Called only by the local launcher. Never lose access to persistent contacts on restart.
export function prepareLocalKey(env) {
  if (env.DATA_KEY || env.NODE_ENV === 'production' || env.K_SERVICE ||
      env.LISTENER === '1' || env.CHANNELS_DRY_RUN !== '1' ||
      env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL) return;
  env.DATA_KEY = randomBytes(32).toString('base64');
}
