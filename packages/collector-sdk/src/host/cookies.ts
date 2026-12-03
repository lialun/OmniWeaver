import { CookieJar } from 'tough-cookie';

/** In-memory jar shared by all runs of one source. Host-only; never exposed to guest code. */
export function createCookieJar(): CookieJar {
  return new CookieJar();
}
