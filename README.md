# cf-redirector

Redirect hostnames on your Cloudflare domains, and manage them from a web page.

There are no placeholder DNS records (`192.0.2.1`, `100::`) and no redirect rules. Each hostname
becomes a [custom domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)
of one Worker, so Cloudflare creates and removes its DNS record and certificate for you.

- **Redirects:** the Worker looks up the visited hostname in D1, counts the visit and redirects.
- **Admin page:** served on the hostname in `ADMIN_HOST`, behind Cloudflare Access. You can add,
  edit, pause and remove redirects there. Without Access in front, it refuses everyone.

## Set up

1. Set `ADMIN_HOST` in `wrangler.jsonc` to the hostname you want for the admin page. Then deploy, which also creates the D1 database, then create the table:

   ```sh
   npm install
   npx wrangler deploy
   npx wrangler d1 migrations apply DB --remote
   ```

2. In Zero Trust, add a self-hosted Access application for the exact `ADMIN_HOST` hostname and allow your
   email. Protect only that hostname. Protecting the whole Worker would make visitors to your redirects sign
   in too. Then add the same hostname as a custom domain in the Worker's **Settings > Domains & Routes**.

3. [Create an API token](https://dash.cloudflare.com/profile/api-tokens) with **Account / Workers Scripts / Edit**
   and **Zone / Zone / Read**, limited to the account and domains you want to redirect. Then store it:

   ```sh
   npx wrangler secret put CF_API_TOKEN
   ```

## Good to know

- **Moving a hostname from a redirect rule:** delete its placeholder DNS record, add the hostname on the admin
  page, then delete the old rule. Redirect rules run before Workers, so an old rule wins until it is gone.
- **Temporary or permanent:** browsers can cache a 301 for a long time, so a later edit may not reach people who
  already visited. The default is 302.
- **Custom domains and Wrangler:** don't list `custom_domain` routes in `wrangler.jsonc`. On deploy, Wrangler
  removes custom domains that aren't in that list, including those added from the admin page.
- Certificates are logged publicly, so hostnames you add aren't secret.

## Develop

```sh
npx wrangler d1 migrations apply DB --local
npm run dev     # admin page on http://localhost:8787
npm test
npm run check   # types
```

To try a redirect locally: `curl -i -H 'Host: go.example.com' http://localhost:8787/`
