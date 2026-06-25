# Customer Fetcher — Railway Deployment

Fetches all 326,888 ENEO customers, saves to CSV, emails it to you.
**Automatically refreshes the Bearer token** when it expires mid-run.

## Railway Environment Variables

| Variable       | Value                              |
|----------------|------------------------------------|
| `API_EMAIL`    | `fjfonkwa@yahoo.co.uk`             |
| `API_PASSWORD` | `perace1`                          |
| `SMTP_HOST`    | `smtp.gmail.com`                   |
| `SMTP_PORT`    | `465`                              |
| `SMTP_USER`    | your Gmail address                 |
| `SMTP_PASS`    | 16-char Gmail App Password         |
| `TO_EMAIL`     | `hillarygrg@gmail.com`             |
| `AUTO_START`   | `true`                             |

**Gmail App Password:** https://myaccount.google.com/apppasswords

## Deploy

```bash
git init && git add . && git commit -m "initial"
# push to GitHub, then connect repo on railway.app
```
