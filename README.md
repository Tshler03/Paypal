# PayClone — Mock PayPal App + Admin CRM (Vercel + Postgres)

A demo payments app: customers log in, top up their own balance, send money to
each other, and view their history — plus a separate **Admin CRM panel** where
you (the operator) can search users, edit anyone's balance, suspend/ban accounts,
reverse transactions, and handle support tickets.

This version is built to deploy live on **Vercel**, using a hosted **Postgres**
database (via the Neon integration in the Vercel Marketplace — this is what
"Vercel Postgres" became after Vercel and Neon merged their offering).

> This is a **mock app**: no real money moves, no real cards are charged. Adding
> funds just credits a number in the database.

---

## How it's built (so you know what you're deploying)

- **Frontend:** plain HTML/CSS/JS, two separate sites — `/app` (customers) and `/admin` (you / your team). No build step.
- **Backend:** one Express app (`/api/index.js`) running as a single Vercel serverless function. All requests to `/api/*` go through it.
- **Database:** Postgres. The very first request after a deploy automatically creates all tables if they don't exist yet — you don't need to run migrations by hand.

---

## Step 1 — Push this project to GitHub

Vercel deploys from a Git repository (GitHub, GitLab, or Bitbucket). If you don't already have this project in a repo:

```bash
cd payclone        # this folder
git init
git add .
git commit -m "Initial commit"
```

Then create a new empty repository on GitHub and push:

```bash
git remote add origin https://github.com/<your-username>/payclone.git
git branch -M main
git push -u origin main
```

## Step 2 — Import the project in Vercel

1. Go to **vercel.com/new**
2. Click **Import Project** and select the GitHub repo you just pushed
3. Vercel will auto-detect it as a generic Node.js project. You don't need to change the build settings — leave **Build Command** and **Output Directory** blank/default
4. Don't click Deploy just yet — first we need the database, so the very first request doesn't fail. (It's fine either way since deploys can be redeployed, but this order avoids a confusing first error.)

## Step 3 — Add a Postgres database

1. In your new Vercel project, go to the **Storage** tab
2. Click **Create Database** → choose **Postgres** (this is the Neon-powered integration — same thing, just rebranded)
3. Pick a region close to you, name it (e.g. `payclone-db`), and create it
4. On the **Connect Project** step, select this project and make sure **Production**, **Preview**, and **Development** are all checked
5. Click **Connect**

Vercel will now automatically inject `DATABASE_URL` (and a few related variables) into your project's environment — you don't need to copy/paste any connection string yourself.

## Step 4 — Add the JWT secrets

Still in your Vercel project: go to **Settings → Environment Variables** and add two values (apply to Production, Preview, and Development):

| Key | Value |
|---|---|
| `JWT_SECRET` | any long random string, e.g. generate one with `openssl rand -hex 32` |
| `JWT_ADMIN_SECRET` | a **different** long random string |

These sign the login tokens for customers and admins separately. Don't reuse the same value for both.

## Step 5 — Deploy

Click **Deploy** (or, if you already deployed in Step 2, go to the **Deployments** tab and click **Redeploy** now that the database and env vars are set).

Once it's live, Vercel gives you a URL like `https://payclone-yourname.vercel.app`.

## Step 6 — Seed the database (one-time)

You need to create the demo accounts and your first admin login. Run this **once**, from your own computer, pointed at the live database:

```bash
npm install -g vercel        # if you don't have the CLI yet
vercel login
cd payclone                  # this project folder
vercel link                  # links this folder to the Vercel project you just created
vercel env pull .env         # downloads DATABASE_URL and your JWT secrets into a local .env
npm install
npm run seed
```

You should see:

```
Created user: asha@example.com / password123
Created user: liam@example.com / password123
Created user: priya@example.com / password123
Created admin: admin@payclone.local / admin123
```

**Change the admin password after your first login** (or just create a new admin from the admin panel and stop using the seeded one — see below).

## Step 7 — Visit your live site

- Customers: `https://your-project.vercel.app/app/login.html`
- Admin panel: `https://your-project.vercel.app/admin/login.html`

Log in with the seeded accounts above, or register a new customer account from the sign-up page.

---

## What customers can do

- Sign up / log in
- **Add money to their own balance** (Wallet page → "Add funds" — this is the mock top-up, simulating pulling from a linked card/bank)
- Withdraw
- Send money to any other user by email
- Add/remove linked "cards" or "bank accounts" (label + last 4 digits only — no real card data is ever collected or needed)
- View full transaction history
- Submit support tickets

## What you (admin) can do

- **Search any user and directly edit their balance** — go to Admin → Users → click a user → "Adjust balance". You enter an amount (positive to credit, negative to debit) and a reason; it's applied instantly and logged.
- Suspend, ban, or reactivate any account
- View every transaction platform-wide, search/filter it, and reverse any completed transfer
- Triage and reply to support tickets
- See a full audit log of every admin action (who did what, when)
- Add other admins with different roles (`support`, `finance`, `super_admin`) — only `super_admin` can manage the admin team itself

---

## Local development (optional)

If you want to run this locally before/instead of touching the live site:

```bash
vercel dev
```

This runs the exact same serverless function + static files locally, using whatever `DATABASE_URL` is in your local `.env` (so it talks to the **same live Postgres database** unless you point it elsewhere — be a little careful with this if you don't want to mix test data with real demo data).

---

## Project structure

```
payclone/
├── vercel.json             # routes /api/* to the one serverless function
├── package.json
├── api/
│   ├── index.js             # the single Express app (one Vercel function)
│   └── _lib/
│       ├── db.js             # Postgres connection + schema creation
│       ├── auth.js           # JWT middleware for users + admins
│       └── routes/
│           ├── auth.js        # customer register/login
│           ├── user.js        # balance, send money, deposit/withdraw, tickets
│           ├── adminAuth.js   # admin login
│           └── admin.js       # dashboard, user mgmt, balance edits, tickets, audit log
├── scripts/
│   ├── seed.js              # one-time script to create demo users + admin
│   └── test-harness.local.js  # dev-only sanity test, not part of the deployed app
└── public/                  # served as static files by Vercel
    ├── index.html            # landing page
    ├── app/                  # customer-facing site
    └── admin/                # admin CRM panel
```

## Notes on money handling

- Balances are stored as **integer cents** (`balance_cents`), never as decimals — this avoids floating-point rounding bugs. Always convert to/from dollars at the edges (the frontend does this for you already).
- Every balance change (send, deposit, withdraw, admin adjustment, reversal) runs inside a single database transaction, so a crash mid-operation can't leave one side credited without the other side being debited.
- Every admin action that touches money or account status writes an entry to `audit_logs` — if you extend the admin panel with new actions, keep calling `logAction(...)` so the trail stays complete.

## Security notes before you show this to real people

- This is a demo/mock project: no KYC, no real payment processor, no real card storage.
- Rotate `JWT_SECRET` and `JWT_ADMIN_SECRET` if they're ever exposed, and don't commit your `.env` file (it's already in `.gitignore`).
- Change or remove the seeded `admin@payclone.local` account once you've created your own admin login.
