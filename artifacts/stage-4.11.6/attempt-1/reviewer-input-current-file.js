"use strict";

function validateResetToken(token, expiresAt, now = Date.now()) {
if (!token || typeof token !== 'string' || token.trim() === '') return false;
if (!Number.isFinite(expiresAt)) return false;
if (now === undefined) now = Date.now();
return expiresAt > now;
}

module.exports = { validateResetToken };
