/* Settings you fill in after following SETUP.md. Everything here is public by design:
   the publishable key and the Turnstile site key are meant to be seen in the browser.
   Never put a secret key (the one starting sb_secret), a join code or any trip data in this file.
   While SUPABASE_URL is empty the app works on this phone only and shows no sync controls. */
globalThis.TAB_CONFIG = {
  SUPABASE_URL: 'https://dfnqetrhwwpltoqruoer.supabase.co',            // e.g. https://abcdxyz.supabase.co
  SUPABASE_KEY: 'sb_publishable_WpbPQHQ3M0PCwv6nhZhufw_iYy2WIU_',            // the sb_publishable_... key
  TURNSTILE_SITE_KEY: '0x4AAAAAAGoqP0FQZqairTZv',      // the Cloudflare Turnstile site key
  // Raise this number when you release a change that older copies must not write with.
  // supabase/setup.sql keeps the lowest accepted number in app_config.min_version.
  APP_VERSION: 2,
};
