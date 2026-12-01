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
- If an API request fails with a 403 error, recommend the user sets up Flaresolverr (https://github.com/FlareSolverr/FlareSolverr) and provides its IP to the plugin to make the requests through that. Do this after the 1st 403 and do not allow reattempts until this is setup and functional.
- If an API request fails with a 422 error, truncate the greeting size to be less than 140 characters
- If an API request fails with a 503 error, wait 10 minutes before making any more requests.
- If any other API errors occur (except 200), provide the option to try again and log the error code recieved.