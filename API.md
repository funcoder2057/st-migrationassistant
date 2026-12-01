# API

## Character.Ai
For Character.Ai data imports, use the c.aibotlist api as specified below.

### Making Requests
-  All requests occur at caibotlist.com/api
- Search for characters at /recovery/search?q=
  - append to the end of this query the first 140 characters of the greeting encoded to URL format
  - also add &creator=&character_name=&fandom=&avatar=&last_seen_days=&content_rating=both to the end of that
  - add an NSFW on/off switch, which will change content_rating=both to either "sfw" or "both".
  - guide the user to login to c.aibotlist and go to their Devtools in their browser, then obtain their "session" cookie.
  - pass this as a cookie header as "session=" followed by the session cookie
  - make 1 request at a time
  - allow the user to select from the provided character possibilities to import one, or allow them to choose none if they are not correct.
  ### Recieving Requests
  - Requests will return as HTTP code, containing the character name, creator and image, as well as if it is NSFW.
  - Parse this to show it to the user in the already existing MigrationAssistant UI, and apply the picture and character name if a character is chosen from this list
  
## Other Providers
There is no API for other providers and there should be no attempt to automatically search.

## Failures
- If an API request fails with a 429 error, wait 10 minutes before making any more requests. 
- If an API request fails with a 401 error and a token was passed, log an error and make no more requests
- If an API request fails with a 403 error, recommend the user sets up Flaresolverr (https://github.com/FlareSolverr/FlareSolverr) and provides its IP to the plugin to make the requests through that. Do this after the 1st 403 and do not allow reattempts until this is setup and functional. See [FlareSolverr](#flaresolverr) below.
- If an API request fails with a 422 error, truncate the greeting size to be less than 140 characters
- If an API request fails with a 503 error, wait 10 minutes before making any more requests.
- If any other API errors occur (except 200), provide the option to try again and log the error code recieved.

## FlareSolverr
Cloudflare can block requests to caibotlist.com with a 403. FlareSolverr (https://github.com/FlareSolverr/FlareSolverr) solves the challenge in a real browser, and the plugin can route Character.Ai searches through it. It is optional and only used for the Auto Search stage.

### Setup
- In the Auto Search stage, open the "Searches blocked by Cloudflare? Use FlareSolverr" section, enter the address of the instance and press "Test connection".
- Accepted formats: `192.168.1.20:8191`, `localhost`, `http://flaresolverr:8191`, `https://flare.example.com`. Port 8191 is assumed when a bare host or IP is given. Only http and https are accepted, credentials in the address are rejected and any path is ignored.
- The address is remembered in SillyTavern's extension settings. The session cookie is never saved.
- The first 403 opens this section automatically and disables searching until the test passes.

### How requests are made
- Test: `GET {address}/` must return a message containing "FlareSolverr", otherwise the address is rejected. A passing test lifts a previous 403 lockout.
- Search: when an address is supplied, the plugin sends `POST {address}/v1` with `cmd: "request.get"`, the same caibotlist.com search URL as a direct request, and the user's `session` cookie in `cookies`.
- The `status` and `response` from FlareSolverr's `solution` are handled exactly like a direct response, so every rule in [Failures](#failures) (429, 503, 401, 422...) still applies.
- A single FlareSolverr browser session is created on first use and reused for later searches, so Cloudflare is only solved once per run. It is destroyed when the plugin unloads.
- Requests are still made one at a time.

### FlareSolverr failures
- Unreachable address, or an address that is not FlareSolverr: the user is asked to fix the address and re-run the test.
- A 403 returned even through FlareSolverr: searching is disabled again until the test is re-run.
- FlareSolverr failing to load the page (e.g. challenge timeout) is retryable, but after 3 consecutive failures searching is disabled until the test is re-run.
- Character image downloads are not routed through FlareSolverr.
