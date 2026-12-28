"use strict";
class IapError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = "IapError";
    this.code = code;
    this.status = status;
  }
}
const bad = (msg) => new IapError("ERR_SEVYN_IAP_BAD_REQUEST", msg, 400);
const notFound = (msg) => new IapError("ERR_SEVYN_IAP_NOT_FOUND", msg, 404);
const unauthorized = (msg) => new IapError("ERR_SEVYN_IAP_UNAUTHORIZED", msg, 401);
const unavailable = (msg) => new IapError("ERR_SEVYN_IAP_PROVIDER_UNAVAILABLE", msg, 503);
module.exports = { IapError, bad, notFound, unauthorized, unavailable };
