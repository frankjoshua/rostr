'use strict';
const STATUS = { bad_request: 400, too_many_rows: 400, unauthorized: 401, forbidden: 403, not_found: 404, conflict: 409, ambiguous: 409, no_channel: 409, host_cannot_launch: 409, invalid: 422 };

class RostrError extends Error {
  constructor(code, detail, extra = {}) {
    super(detail);
    this.code = code;
    this.detail = detail;
    this.extra = extra;
  }
}

function fail(code, detail, extra) { throw new RostrError(code, detail, extra); }

module.exports = { STATUS, RostrError, fail };
