/**
 * Revisión del panel, la API y la plataforma (08/12/2026). Cada prueba evita un fallo concreto
 * que se encontró leyendo el código; ninguno había pasado en producción (todo sigue en beta).
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AlmacenLocal } from '../../src/almacen/almacen.js';
import { crearApp } from '../../src/api/app.js';
import { crearLlaveApi } from '../../src/api/llaves.js';
import { emitirComprobante } from '../../src/comprobantes/emitir.js';
import type { Db } from '../../src/db/conexion.js';
import { solicitudBoleta } from '../ayudantes.js';
import { ErrorInvitacion, invitar, nuevoEnlace } from '../../src/panel/invitaciones.js';
import { asignarEmpresa, crearUsuario } from '../../src/panel/usuarios.js';
import { iniciarPrueba, registrarPago } from '../../src/plataforma/suscripciones.js';
import { generarLlaveMaestra } from '../../src/seguridad/cifrado.js';
import { digitoVerificadorRuc } from '../../src/validaciones/documentos.js';
import { URL_PRUEBAS, crearEmpresa, panelDePrueba, prepararBase } from './base-prueba.js';

const nuevoRuc = () => {
  const base = `20${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
  return base + digitoVerificadorRuc(base);
};

describe.skipIf(!URL_PRUEBAS)('revisión del panel y la API', () => {
  let db: Db;
  let app: ReturnType<typeof crearApp>;
  let panel: ReturnType<typeof panelDePrueba>;
  const llaveMaestra = Buffer.from(generarLlaveMaestra(), 'base64');
  const formulario = () => `PANEL-${crypto.randomUUID()}`;

  beforeAll(async () => {
    db = await prepararBase();
    const almacen = new AlmacenLocal(await mkdtemp(join(tmpdir(), 'almacen-revision-')));
    app = crearApp({ db, fallosPorMinuto: 1000, enviarAlEmitir: false, servicios: { almacen, llaveMaestra, algoritmo: 'SHA256', crearCliente: () => { throw new Error('sin SUNAT'); } } });
    panel = panelDePrueba(app, db, llaveMaestra);
  });
  afterAll(async () => {
    await db?.end();
  });

  const boleta = (extra: Record<string, unknown> = {}) => ({
    pedido: formulario(), canal: 'WhatsApp', tipo: 'BOLETA',
    cliente: { tipoDocumento: 'DNI', numero: '12345678', nombre: 'JUAN PEREZ' },
    items: [{ descripcion: 'Tarima', cantidad: 1, precio: '100.00' }],
    ...extra,
  });

  it('un VENDEDOR no emite notas de crédito por la ruta de boletas y facturas', async () => {
    const f = await crearEmpresa(db, nuevoRuc());
    const vendedor = await panel.entrar(f.empresaId, 'VENDEDOR');
    const venta = await (await panel.pedir('/panel/api/comprobantes', { cookie: vendedor, cuerpo: boleta() })).json();
    const r = await panel.pedir('/panel/api/comprobantes', { cookie: vendedor, cuerpo: boleta({
      tipo: 'NOTA_CREDITO', notaCredito: { tipo: 'BOLETA', serie: 'B001', numero: Number(String(venta.numero).split('-')[1]), motivo: '07', descripcion: 'x' },
    }) });
    expect(r.status).toBe(422);
    expect((await db.query(`SELECT count(*)::int AS n FROM comprobantes WHERE empresa_id = $1 AND tipo_comprobante = '07'`, [f.empresaId])).rows[0].n).toBe(0);
  });

  it('el dueño de una empresa no puede dar un enlace a quien también está en otra', async () => {
    const a = await crearEmpresa(db, nuevoRuc());
    const b = await crearEmpresa(db, nuevoRuc());
    const duenoA = (await crearUsuario(db, { email: `a-${crypto.randomUUID()}@prueba.pe`, nombre: 'Dueño A', contrasena: 'clave larga de prueba 1', llaveMaestra })).usuarioId;
    // X está en las dos empresas y, por ejemplo, recuperando su acceso (sin segundo paso activo).
    const x = (await crearUsuario(db, { email: `x-${crypto.randomUUID()}@prueba.pe`, nombre: 'X', contrasena: 'clave larga de prueba 2', llaveMaestra })).usuarioId;
    await asignarEmpresa(db, x, a.empresaId, 'CONTADOR');
    await asignarEmpresa(db, x, b.empresaId, 'DUENO');
    await expect(nuevoEnlace(db, { usuarioId: x, empresaId: a.empresaId, creadaPor: duenoA })).rejects.toThrow(/otra empresa/);
  });

  it('invitar a quien ya está en la empresa no le cambia el rol (un dueño no se degrada solo)', async () => {
    const f = await crearEmpresa(db, nuevoRuc());
    const email = `d-${crypto.randomUUID()}@prueba.pe`;
    const dueno = (await crearUsuario(db, { email, nombre: 'Dueño', contrasena: 'clave larga de prueba 3', llaveMaestra })).usuarioId;
    await asignarEmpresa(db, dueno, f.empresaId, 'DUENO');
    await expect(invitar(db, { email, nombre: 'Dueño', empresaId: f.empresaId, rol: 'VENDEDOR', creadaPor: dueno })).rejects.toBeInstanceOf(ErrorInvitacion);
    expect((await db.query(`SELECT rol::text FROM usuario_empresa WHERE usuario_id = $1`, [dueno])).rows[0].rol).toBe('DUENO');
  });

  it('VENDEDOR no ve compras ni costos', async () => {
    const f = await crearEmpresa(db, nuevoRuc());
    const vendedor = await panel.entrar(f.empresaId, 'VENDEDOR');
    expect((await panel.pedir('/panel/api/compras', { cookie: vendedor })).status).toBe(403);
    await db.query(`INSERT INTO productos (empresa_id, sku, nombre, precio_con_igv, costo_promedio, controla_stock) VALUES ($1, 'P-1', 'Tarima', 100, 60, true)`, [f.empresaId]);
    const r = await panel.pedir('/panel/api/stock', { cookie: vendedor });
    if (r.status === 200) for (const x of (await r.json()).stock) expect(x.costoPromedio).toBeNull();
    const dueno = await panel.entrar(f.empresaId, 'DUENO');
    const d = await panel.pedir('/panel/api/stock', { cookie: dueno });
    if (d.status === 200) expect((await d.json()).stock.find((x: { sku: string }) => x.sku === 'P-1')?.costoPromedio).toBe('60.00');
  });

  it('en el CSV de ventas la nota de crédito resta', async () => {
    const f = await crearEmpresa(db, nuevoRuc());
    const dueno = await panel.entrar(f.empresaId, 'DUENO');
    const venta = await (await panel.pedir('/panel/api/comprobantes', { cookie: dueno, cuerpo: boleta() })).json();
    await db.query(`UPDATE comprobantes SET estado = 'ACEPTADO' WHERE id = $1`, [venta.id]);
    const dev = await panel.pedir(`/panel/api/comprobantes/${venta.id}/devolucion`, { cookie: dueno, cuerpo: { motivo: 'Devolución' } });
    expect(dev.status, await dev.clone().text()).toBe(201);
    const mes = new Date().toISOString().slice(0, 7);
    const csv = Buffer.from(await (await panel.pedir(`/panel/api/exportar?mes=${mes}`, { cookie: dueno })).arrayBuffer()).subarray(3).toString('utf8');
    const nota = csv.split('\n').find((l) => l.includes('Nota de crédito'))!;
    expect(nota).toContain(';-84.75;-15.25;-100.00;'); // números que Excel suma, sin apóstrofo
  });

  it('plan vencido: las notas de crédito sí se emiten; un pedido de OTRO canal no abre la puerta', async () => {
    const f = await crearEmpresa(db, nuevoRuc());
    const llave = (await crearLlaveApi(db, { empresaId: f.empresaId, canalId: f.canalTienda })).llave;
    const api = (cuerpo: unknown) => app.request('/v1/comprobantes', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${llave}` }, body: JSON.stringify(cuerpo),
    });
    const venta = await (await api({ pedido: 'T-1', tipo: 'BOLETA', cliente: { tipoDocumento: 'DNI', numero: '12345678', nombre: 'JUAN' }, items: [{ descripcion: 'Tarima', cantidad: 1, precio: '100.00' }] })).json();
    await iniciarPrueba(db, { empresaId: f.empresaId });
    await db.query(`UPDATE suscripciones SET estado = 'SUSPENDIDA' WHERE empresa_id = $1`, [f.empresaId]);
    // Boleta nueva: bloqueada.
    expect((await api({ pedido: 'T-2', tipo: 'BOLETA', cliente: { tipoDocumento: 'DNI', numero: '12345678', nombre: 'JUAN' }, items: [{ descripcion: 'X', cantidad: 1, precio: '10.00' }] })).status).toBe(403);
    // El mismo número de pedido ya usado en otro canal (el manual) no la deja pasar.
    await db.query(`UPDATE suscripciones SET estado = 'ACTIVA' WHERE empresa_id = $1`, [f.empresaId]);
    const manual = await emitirComprobante(db, { empresaId: f.empresaId, canalId: f.canalManual, pedidoExternoId: 'T-3', solicitud: solicitudBoleta() });
    expect(manual.resultado).toBe('EMITIDO');
    await db.query(`UPDATE suscripciones SET estado = 'SUSPENDIDA' WHERE empresa_id = $1`, [f.empresaId]);
    expect((await api({ pedido: 'T-3', tipo: 'BOLETA', cliente: { tipoDocumento: 'DNI', numero: '12345678', nombre: 'JUAN' }, items: [{ descripcion: 'X', cantidad: 1, precio: '10.00' }] })).status).toBe(403);
    // Nota de crédito: es corregir ante SUNAT, no se frena.
    const nc = await api({
      pedido: 'T-4', tipo: 'NOTA_CREDITO', cliente: { tipoDocumento: 'DNI', numero: '12345678', nombre: 'JUAN' },
      notaCredito: { tipo: 'BOLETA', serie: 'B001', numero: Number(String(venta.numero).split('-')[1]), motivo: '01', descripcion: 'Anulación' },
      items: [{ descripcion: 'Tarima', cantidad: 1, precio: '100.00' }],
    });
    expect(nc.status).toBe(201);
  });

  it('dos pagos del plan a la vez: se extiende dos meses (no uno con dos cobros)', async () => {
    const f = await crearEmpresa(db, nuevoRuc());
    const admin = (await crearUsuario(db, { email: `p-${crypto.randomUUID()}@prueba.pe`, nombre: 'Admin', contrasena: 'clave larga de prueba 4', llaveMaestra })).usuarioId;
    const hoy = '2026-12-01';
    await iniciarPrueba(db, { empresaId: f.empresaId, hoy });
    const [a, b] = await Promise.all([1, 2].map(() => registrarPago(db, { empresaId: f.empresaId, periodo: 'MENSUAL', medio: 'Yape', usuarioId: admin, hoy })));
    expect(new Set([a!.hasta, b!.hasta]).size).toBe(2);
    expect((await db.query(`SELECT vence_en::text AS v FROM suscripciones WHERE empresa_id = $1`, [f.empresaId])).rows[0].v).toBe('2027-02-15');
  });

  it('un cuerpo «null» es un dato inválido, no un error interno', async () => {
    const f = await crearEmpresa(db, nuevoRuc());
    const llave = (await crearLlaveApi(db, { empresaId: f.empresaId, canalId: f.canalTienda })).llave;
    const r = await app.request('/v1/comprobantes/00000000-0000-4000-8000-000000000000/pagos', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${llave}` }, body: 'null',
    });
    expect(r.status).toBeLessThan(500);
  });
});
