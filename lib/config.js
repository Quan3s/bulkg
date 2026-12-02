export const CONFIG = {
  version: '1.0.0',
  port: Number(process.env.PORT || 8787),
  host: process.env.HOST || '0.0.0.0',
  maxEmailsPerJob: Number(process.env.MAX_EMAILS || 20000),
  maxJobs: Number(process.env.MAX_JOBS || 200),
  maxProxies: Number(process.env.MAX_PROXIES || 500),
  heloDomain: process.env.HELO_DOMAIN || 'mail.example.com',
  mailFromDomain: process.env.MAIL_FROM_DOMAIN || 'example.com',
  defaultTimeoutMs: Number(process.env.SMTP_TIMEOUT_MS || 15000),
};
