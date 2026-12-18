export class ApiError extends Error {
  constructor(status, code, message, details, extra) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.extra = extra;
  }
}
