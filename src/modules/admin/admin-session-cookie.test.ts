/** The dashboard session cookie: flags on sign-in, and matching flags on sign-out so browsers drop it. */
import express from 'express';
import request from 'supertest';
import { verifyOtp, logout } from './admin-auth.controller';
import * as otpLogin from './admin-otp-login.service';
import * as authService from './admin-auth.service';

const app = express();
app.use(express.json());
app.post('/verify', verifyOtp);
app.post('/logout', logout);

const originalNodeEnv = process.env.NODE_ENV;
beforeEach(() => {
  jest.spyOn(otpLogin, 'verifyLoginOtp').mockResolvedValue({ token: 'signed-token', user: {} } as never);
  jest.spyOn(authService, 'logout').mockResolvedValue(undefined as never);
});
afterEach(() => {
  process.env.NODE_ENV = originalNodeEnv;
  jest.restoreAllMocks();
});

const cookieOf = (res: request.Response) => String(res.headers['set-cookie']);
const signIn = () => request(app).post('/verify').send({ challengeId: 'a'.repeat(48), otp: '1234' });

describe('admin session cookie', () => {
  it('is HttpOnly, Secure, SameSite=Strict and host-only in production', async () => {
    process.env.NODE_ENV = 'production';
    const cookie = cookieOf(await signIn());
    expect(cookie).toMatch(/^selorg_admin_token=signed-token;/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/Path=\//);
    expect(cookie).not.toMatch(/Domain=/i);
  });

  it('is cleared with the same flags on sign-out', async () => {
    process.env.NODE_ENV = 'production';
    const cookie = cookieOf(await request(app).post('/logout'));
    expect(cookie).toMatch(/^selorg_admin_token=;/);
    expect(cookie).toMatch(/Expires=Thu, 01 Jan 1970/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Strict/);
  });

  it('works over plain http in development', async () => {
    process.env.NODE_ENV = 'development';
    const cookie = cookieOf(await signIn());
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).not.toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Lax/);
  });
});
