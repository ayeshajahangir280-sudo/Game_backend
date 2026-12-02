export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
export class BadRequestException extends HttpError {
  constructor(message = 'Bad request') {
    super(400, message);
  }
}
export class UnauthorizedException extends HttpError {
  constructor(message = 'Please sign in again.') {
    super(401, message);
  }
}
export class ForbiddenException extends HttpError {
  constructor(message = 'You are not allowed to do that.') {
    super(403, message);
  }
}
export class NotFoundException extends HttpError {
  constructor(message = 'Not found') {
    super(404, message);
  }
}
export class ConflictException extends HttpError {
  constructor(message = 'Conflict') {
    super(409, message);
  }
}
