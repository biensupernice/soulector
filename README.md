# Soulector

Experience it at [soulector.app](https://soulector.app)

#### An overview by [jalvarado91](https://github.com/jalvarado91)

Soulector is many things: an experiment, a tool, an expression self, and a way to give back to a small community.


At the most ovbious it's a music player. As a tool, it's an easy and delightful way of introducing people to what I (and a like minded community) believe is a different and interesting way of experiencing music. 

At deeper layer it's an aggregation and curation of long form mixes by Selectors and collectives that have had an impact in my music journey.

And as an experiment, it's also a test bench for different technoligies through time. This repo in itself is v2 which continues efforts from the original repo at [jalvarado91/soulector](https://github.com/jalvarado91/soulector).

As a core principle, soulector should always be open, and built with purpose. UX is paramount and iterated on carefully with with intent. And in the spirit of being accessible, soulector leverages and pushes the web at it's core. 

I hope you get something from it too. 

## Working on it

The web app is Next.js with tRPC and MongoDB. The iOS app lives in [`ios/`](ios/) and has its own notes there.

```bash
docker compose up -d                  # MongoDB on localhost:27017
cp .env.local.sample .env.local       # then fill in MONGO_CONNECTION_STRING
npm install
npm run dev                           # http://localhost:3000
```

### Admin

`/admin` and the internal tRPC procedures share one login, kept in the database rather than in the host's environment:

- `scripts/set-admin-login.mjs` sets the username and password.
- `scripts/admin-sign-in-link.mjs` prints a one-time link that signs a device in for 90 days. Scripts can send the same session as the `soulector_admin` cookie.

When a request is turned away, the 401 says why: no credentials, a wrong login, or a session that expired or was signed out.

### Transcripts

Episode transcripts are drafted outside this repo and arrive as edit requests through `admin.submitEditRequests`. Each carries the checks behind it: which lines are backed by published lyrics, by a second model, or by ear.

Review them at `/admin?transcripts=1`. Publish what the checks back, hold what needs another look, and fix single lines in the editor. Published transcripts appear on each episode on the web and in the iOS app.
