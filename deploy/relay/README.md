# Relay

A tiny relay that lets the cloud server reach the services that turn Cloudflare Workers away. Every Worker on Cloudflare sends its requests from a few shared addresses, and:

- AniList blocks them (a 403 saying "You have been manually blocked").
- Torrentio and ElfHosted's public add-ons (AIOStreams, Comet, MediaFusion, Jackettio, …) count requests per address, so they're usually over the limit: Torrentio answers 429, the add-ons a single "public rate-limit exceeded" stream. Searches then find nothing, and the apps say a title is unavailable.
- TheIntroDB (skip intro, recap and credits times) allows each address 30 requests every 10 seconds, so its times often don't come.

The relay runs on Google Cloud Run and passes those requests on from Google's addresses, unchanged. The server keeps the rate limits and the caches. Which hosts go through it is `RELAYED_HOSTS` in [apps/server/src/net.ts](../../apps/server/src/net.ts); the relay passes requests on to the same list (`RELAY_HOSTS`, below) and nowhere else. It answers only requests carrying `RELAY_SECRET`, never follows redirects (it hands them back), and logs each request's host and status, not its address: an add-on's address can hold its key.

Cloud Run's addresses are shared too, with other Google Cloud customers, just far less crowded with these requests. If they start turning it away as well, give the service a fixed address of its own: a Cloud NAT gateway with a reserved IP, through Direct VPC egress.

## Setup

1. Make a Google Cloud project with billing, and turn on Cloud Run and Cloud Build:

```sh
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com
```

2. Deploy it from this folder with a long random secret:

```sh
cd deploy/relay
SECRET=$(openssl rand -base64 32)
gcloud run deploy strata-relay --source . --region us-east1 --allow-unauthenticated \
  --set-env-vars "RELAY_SECRET=$SECRET" --max-instances 2 --memory 256Mi
```

`us-east1` is near the server (Neon's `us-east-2`). Only requests with the secret are passed on, so the service is public to Cloud Run, not to the world. To change the hosts it passes requests to, set `RELAY_HOSTS` (comma-separated; a leading `.` covers a domain's subdomains), and `RELAYED_HOSTS` in the server to match. When adding one, deploy the relay first: until it knows a host, it refuses the server's requests to it.

3. On the Worker, set these as secrets:

```sh
cd deploy/cloudflare
npx wrangler secret put STRATA_RELAY_URL      # the service URL gcloud printed
npx wrangler secret put STRATA_RELAY_SECRET   # the same string as RELAY_SECRET
```

Without both, the server asks those services directly, as the home server does.
