import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VISTAS = path.join(raiz, 'Codigo', 'js', 'views');

/**
 * Guarda contra un bug real: una función de la vista usaba una variable declarada
 * dentro de render() y tronaba con ReferenceError al hacer clic, dejando el botón
 * sin reacción y sin ningún mensaje.
 *
 * Regla: si un nombre se declara SÓLO dentro de render(), ninguna otra función del
 * archivo puede usarlo. Si la necesita, la lee o la recibe como parámetro.
 */

/** Deja sólo código: quita comentarios y el contenido de cadenas y plantillas. */
function soloCodigo(texto) {
  return texto
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/`(?:\\[\s\S]|[^`\\])*`/g, '""')
    .replace(/'(?:\\.|[^'\\\n])*'/g, '""')
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""');
}

function rangoDeFuncion(texto, inicioFirma) {
  const llave = texto.indexOf('{', inicioFirma);
  if (llave < 0) return null;
  let nivel = 0;
  for (let i = llave; i < texto.length; i++) {
    if (texto[i] === '{') nivel++;
    else if (texto[i] === '}') {
      nivel--;
      if (nivel === 0) return { desde: llave, hasta: i + 1 };
    }
  }
  return null;
}

const PALABRAS_RESERVADAS = new Set([
  'async', 'await', 'if', 'else', 'for', 'while', 'return', 'try', 'catch', 'finally',
  'function', 'const', 'let', 'var', 'new', 'typeof', 'of', 'in', 'switch', 'case',
]);

/** Declaraciones hechas directamente en el cuerpo de render(), no en funciones anidadas. */
function declaracionesDeNivel1(cuerpo) {
  const nombres = new Set();
  let nivel = 0;
  for (let i = 0; i < cuerpo.length; i++) {
    const c = cuerpo[i];
    if (c === '{') { nivel++; continue; }
    if (c === '}') { nivel--; continue; }
    if (nivel !== 1) continue;
    const resto = cuerpo.slice(i, i + 200);
    const m = resto.match(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)/);
    if (m && (i === 0 || /[;{}\s]/.test(cuerpo[i - 1]))) nombres.add(m[1]);
  }
  return nombres;
}

function declaraciones(trozo) {
  const nombres = new Set();
  for (const m of trozo.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) nombres.add(m[1]);
  // Desestructuración: const { a, b } = ...  y  const [a, b] = ...
  for (const m of trozo.matchAll(/\b(?:const|let|var)\s*[{[][^}\]]*[}\]]\s*=/g)) {
    for (const n of m[0].matchAll(/([A-Za-z_$][\w$]*)\s*(?::|,|}|\])/g)) nombres.add(n[1]);
  }
  for (const m of trozo.matchAll(/\(([^)]*)\)\s*(?:=>|\{)/g)) {
    for (const parte of m[1].split(',')) {
      const limpio = parte.trim().split(/[:=\s]/)[0];
      if (/^[A-Za-z_$][\w$]*$/.test(limpio)) nombres.add(limpio);
    }
  }
  return nombres;
}

const archivos = fs.readdirSync(VISTAS).filter(f => f.endsWith('.js'));

test('hay vistas que revisar', () => {
  assert.ok(archivos.length >= 10, `sólo se encontraron ${archivos.length} vistas`);
});

for (const archivo of archivos) {
  test(`${archivo}: los querySelector usan ids que existen en la vista`, () => {
    const texto = fs.readFileSync(path.join(VISTAS, archivo), 'utf8');

    // ids que la vista declara en su propio markup
    const declarados = new Set();
    for (const m of texto.matchAll(/id=["']([\w-]+)["']/g)) declarados.add(m[1]);
    for (const m of texto.matchAll(/id=["']([\w-]+)["']/g)) declarados.add(m[1]);

    // ids que la vista intenta consultar
    const consultados = new Set();
    for (const m of texto.matchAll(/querySelector\(\s*['"]#([\w-]+)['"]/g)) consultados.add(m[1]);
    for (const m of texto.matchAll(/getElementById\(\s*['"]([\w-]+)['"]/g)) consultados.add(m[1]);

    // ids que viven en index.html, no en la vista
    const GLOBALES = new Set(['app', 'toast-container']);
    const inexistentes = [...consultados]
      .filter(id => !declarados.has(id) && !GLOBALES.has(id))
      .sort();
    assert.deepEqual(inexistentes, [], `${archivo}: consulta ids que no existen en su markup: ${inexistentes.join(', ')}`);
  });
}

for (const archivo of archivos) {
  test(`${archivo}: ninguna función usa variables locales de render()`, () => {
    const texto = fs.readFileSync(path.join(VISTAS, archivo), 'utf8');
    const firma = texto.search(/export\s+(?:async\s+)?function\s+render\s*\(/);
    if (firma < 0) return; // la vista no exporta render: nada que revisar

    const rango = rangoDeFuncion(texto, firma);
    assert.ok(rango, `${archivo}: no se pudo delimitar render()`);

    const dentroDeRender = texto.slice(rango.desde, rango.hasta);
    const fueraDeRender = soloCodigo(texto.slice(0, rango.desde) + texto.slice(rango.hasta));

    const locales = declaracionesDeNivel1(dentroDeRender);
    const declaradasFuera = declaraciones(fueraDeRender);

    const sospechosas = [...locales]
      .filter(nombre => !PALABRAS_RESERVADAS.has(nombre))
      .filter(nombre => !declaradasFuera.has(nombre))
      .filter(nombre => new RegExp(`(?<![.\\w$])${nombre.replace(/\$/g, '\\$')}(?![\\w$])`).test(fueraDeRender))
      .sort();

    assert.deepEqual(sospechosas, [], `${archivo}: ${sospechosas.join(', ')} se declara en render() y se usa fuera`);
  });
}
