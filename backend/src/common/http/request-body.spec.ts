import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AuthController } from '../../modules/auth/auth.controller';
import { AuthService } from '../../modules/auth/auth.service';
import { AdminController } from '../../modules/admin/admin.controller';
import { AdminService } from '../../modules/admin/admin.service';
import { registerRequestBodyParsers } from './request-body';

describe('public request boundaries', () => {
  const loginWithPassword = jest.fn().mockResolvedValue({ ok: true });
  let app: INestApplication;
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [AuthController, AdminController],
      providers: [
        { provide: AuthService, useValue: { loginWithPassword } },
        { provide: AdminService, useValue: {} },
      ],
    }).compile();
    app = module.createNestApplication({ bodyParser: false });
    registerRequestBodyParsers(app);
    await app.init();
  });
  beforeEach(() => loginWithPassword.mockClear());
  afterAll(async () => app.close());
  it('accepts a normal body and rejects excessive depth before validation', async () => {
    const credentials = {
      email: 'test@example.invalid',
      password: 'example-only',
    };
    const nested = Array.from({ length: 34 }).reduce<unknown>(
      (value) => [value],
      null,
    );
    await request(app.getHttpServer())
      .post('/auth/login')
      .send({ ...credentials, extra: nested })
      .expect(400);
    expect(loginWithPassword).not.toHaveBeenCalled();
    await request(app.getHttpServer())
      .post('/auth/login')
      .send(credentials)
      .expect(201);
    expect(loginWithPassword).toHaveBeenCalledTimes(1);
  });
  it('limits authentication request bytes', async () => {
    await request(app.getHttpServer())
      .post('/auth/login')
      .send({ extra: 'x'.repeat(17000) })
      .expect(413);
    expect(loginWithPassword).not.toHaveBeenCalled();
  });
  it('has no Docker log, listing, or control routes', async () => {
    const http = request(app.getHttpServer());
    await http.get('/api/admin/containers').expect(404);
    await http.get('/api/admin/containers/logs').expect(404);
    await http.post('/api/admin/containers/unit/restart').expect(404);
    await http.post('/api/admin/containers/unit/stop').expect(404);
  });
});
