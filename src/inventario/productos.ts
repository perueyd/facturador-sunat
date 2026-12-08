/**
 * Catálogo de productos (por SKU) y ajustes manuales de stock.
 */
import { dec } from '../dinero.js';
import { enTransaccion, type Db, type Tx } from '../db/conexion.js';
import { revisarStock, stockDe } from './stock.js';

export interface DatosProducto {
  sku: string;
  nombre: string;
  /** Precio de venta con IGV, como texto. */
  precio: string;
  unidad?: string;
  controlaStock?: boolean;
  stockMinimo?: string;
  marca?: string;
  /** Lo que lee el escáner (EAN, UPC…). Vacío = se quita. */
  codigoBarras?: string;
  /** Categoría (ej. "Tarimas"). Sin el campo se conserva la que tenía; vacía = se quita. */
  categoria?: string;
}

/**
 * Categoría limpia: espacios de más fuera y, si ya existe una igual con otras mayúsculas, se usa
 * esa ("tarimas" → "Tarimas"), para no terminar con dos categorías que son la misma.
 */
export async function normalizarCategoria(db: Db | Tx, empresaId: string, texto: string): Promise<string | null> {
  const c = texto.replace(/\s+/g, ' ').trim();
  if (!c) return null;
  if (c.length > 40) throw new ErrorInventario('La categoría es muy larga (máximo 40 letras).');
  const igual = await db.query(`SELECT categoria FROM productos WHERE empresa_id = $1 AND lower(categoria) = lower($2) LIMIT 1`, [empresaId, c]);
  return (igual.rows[0]?.categoria as string | undefined) ?? c;
}

export class ErrorInventario extends Error {}

/** Crea o actualiza un producto por su SKU. El costo promedio solo lo cambian las compras. */
/** SKU en mayúsculas, o undefined si no es válido (letras, números, punto, guion o guion bajo; máx. 40). */
export function normalizarSku(texto: string): string | undefined {
  const sku = texto.trim().toUpperCase();
  return /^[A-Z0-9][A-Z0-9._-]{0,39}$/.test(sku) ? sku : undefined;
}

export async function guardarProducto(db: Db, empresaId: string, p: DatosProducto, usuarioId?: string): Promise<string> {
  const sku = normalizarSku(p.sku);
  if (!sku) throw new ErrorInventario('SKU inválido: letras, números, punto, guion o guion bajo (máx. 40).');
  if (!p.nombre.trim()) throw new ErrorInventario('Falta el nombre del producto.');
  // Un precio mal escrito («1,50», «S/ 20») se explica; antes daba un error interno.
  const numero = (texto: string, que: string) => {
    try {
      return dec(texto);
    } catch {
      throw new ErrorInventario(`${que} no es un número válido: escríbelo con punto decimal, por ejemplo 150.50.`);
    }
  };
  const precio = numero(p.precio, 'El precio');
  if (precio.isNegative()) throw new ErrorInventario('El precio no puede ser negativo.');
  const minimo = p.stockMinimo === undefined ? null : numero(p.stockMinimo, 'El stock mínimo');
  const barras = p.codigoBarras?.trim() || null;
  if (barras && !/^[A-Za-z0-9._-]{3,40}$/.test(barras)) throw new ErrorInventario('Código de barras inválido: solo letras y números (3 a 40).');
  if (barras) {
    const otro = await db.query(`SELECT sku FROM productos WHERE empresa_id = $1 AND codigo_barras = $2 AND sku <> $3`, [empresaId, barras, sku]);
    if (otro.rows[0]) throw new ErrorInventario(`Ese código de barras ya es del producto ${otro.rows[0].sku}.`);
  }
  let marcaId: string | null = null;
  if (p.marca) {
    const m = await db.query(`SELECT id FROM marcas WHERE empresa_id = $1 AND lower(nombre) = lower($2)`, [empresaId, p.marca]);
    if (!m.rows[0]) throw new ErrorInventario(`No existe la marca "${p.marca}".`);
    marcaId = m.rows[0].id as string;
  }
  const categoria = p.categoria === undefined ? null : await normalizarCategoria(db, empresaId, p.categoria);
  const r = await db.query(
    `INSERT INTO productos (empresa_id, sku, nombre, precio_con_igv, unidad_medida, controla_stock, stock_minimo, marca_id, codigo_barras, categoria)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $11)
     ON CONFLICT (empresa_id, sku) DO UPDATE SET nombre = EXCLUDED.nombre, precio_con_igv = EXCLUDED.precio_con_igv,
       unidad_medida = EXCLUDED.unidad_medida, controla_stock = EXCLUDED.controla_stock, stock_minimo = EXCLUDED.stock_minimo,
       marca_id = coalesce(EXCLUDED.marca_id, productos.marca_id), activo = true,
       -- Sin código en el formulario se conserva el que tenía (no se borra por olvido).
       codigo_barras = CASE WHEN $10 THEN EXCLUDED.codigo_barras ELSE productos.codigo_barras END,
       categoria = CASE WHEN $12 THEN EXCLUDED.categoria ELSE productos.categoria END
     RETURNING id`,
    [empresaId, sku, p.nombre.trim(), precio.toString(), p.unidad ?? 'NIU', p.controlaStock ?? true, minimo?.toString() ?? null, marcaId, barras,
      p.codigoBarras !== undefined, categoria, p.categoria !== undefined],
  );
  // Quién cambió el precio o el nombre, y cuándo (CLAUDE.md: log de cada acción).
  await db.query(
    `INSERT INTO auditoria (empresa_id, usuario_id, accion, entidad, entidad_id, despues) VALUES ($1, $2, 'GUARDAR_PRODUCTO', 'productos', $3, $4)`,
    [empresaId, usuarioId ?? null, r.rows[0].id, JSON.stringify({ sku, nombre: p.nombre.trim(), precio: precio.toString(), stockMinimo: minimo?.toString() ?? null })],
  );
  return r.rows[0].id as string;
}

/** Ajuste manual (inventario físico, merma, producto dañado…). Motivo obligatorio. */
export async function ajustarStock(db: Db, empresaId: string, sku: string, cantidad: string, motivo: string, usuarioId?: string): Promise<string> {
  if (!motivo.trim()) throw new ErrorInventario('Indica el motivo del ajuste (ej. "conteo físico", "producto dañado").');
  const c = dec(cantidad);
  if (c.isZero()) throw new ErrorInventario('La cantidad del ajuste no puede ser cero (usa + para entrada, − para salida).');
  return enTransaccion(db, async (tx) => {
    const p = await tx.query(`SELECT id FROM productos WHERE empresa_id = $1 AND sku = $2 FOR UPDATE`, [empresaId, sku.toUpperCase()]);
    const id = p.rows[0]?.id as string | undefined;
    if (!id) throw new ErrorInventario(`No existe el producto ${sku}.`);
    await tx.query(
      `INSERT INTO movimientos_stock (empresa_id, producto_id, tipo, cantidad, motivo, usuario_id) VALUES ($1, $2, 'AJUSTE', $3, $4, $5)`,
      [empresaId, id, c.toString(), motivo.trim(), usuarioId ?? null],
    );
    await revisarStock(tx, empresaId, [id]);
    return (await stockDe(tx, id)).toString();
  });
}

export interface FilaStock {
  sku: string;
  nombre: string;
  stock: string;
  minimo: string | null;
  costoPromedio: string | null;
  bajoMinimo: boolean;
}

export async function listarStock(db: Db, empresaId: string): Promise<FilaStock[]> {
  const r = await db.query(
    `SELECT p.sku, p.nombre, p.stock_minimo, p.costo_promedio, coalesce(sum(m.cantidad), 0)::text AS stock
     FROM productos p LEFT JOIN movimientos_stock m ON m.producto_id = p.id
     WHERE p.empresa_id = $1 AND p.activo AND p.controla_stock
     GROUP BY p.id ORDER BY p.sku`,
    [empresaId],
  );
  return r.rows.map((f) => {
    const stock = dec(f.stock as string);
    return {
      sku: f.sku, nombre: f.nombre, stock: stock.toString(),
      minimo: f.stock_minimo === null ? null : dec(f.stock_minimo as string).toString(),
      costoPromedio: f.costo_promedio === null ? null : dec(f.costo_promedio as string).toFixed(2),
      bajoMinimo: stock.isNegative() || (f.stock_minimo !== null && stock.lte(dec(f.stock_minimo as string))),
    };
  });
}
