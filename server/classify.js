// Motor de clasificación de movimientos: comercio, tipo de movimiento, categoría, subcategoría y confianza.
// Se usa para todo: extractos importados, bancos conectados, gastos manuales, tickets, ingresos y devoluciones.
// Orden de prioridad: tus reglas > tu historial > tu diccionario > diccionario general > IA (opcional) > sin clasificar.
// Nunca se inventa un establecimiento: solo se usa texto que aparece en la descripción.
const { norm } = require('./statements');

const up = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();

// Prefijos que los bancos añaden y no forman parte del nombre del comercio
const NOISE = [
  /\b(COMPRA|PAGO)\s+(CON\s+)?(TARJ(ETA)?\.?|TJ\.?)(\s+(CREDITO|DEBITO|CRED\.?|DEB\.?))?(\s+EN)?\b/g,
  /\b(DEVOLUCION|REEMBOLSO|ANULACION|RETROCESION|ABONO)(\s+(DE|DEL))?(\s+(LA\s+)?COMPRA)?(\s+(EN|DE))?\b/g,
  /\bCOMPRA\s+(EN|INTERNET( EN)?|ONLINE)\b/g, /^\s*COMPRA\b/g, /\bPAGO\s+(MOVIL|MOVIL EN|EN|CONTACTLESS|APPLE PAY|GOOGLE PAY)\b/g,
  /\bCON LA TARJETA\b.*?\bEN\b/g, /\bTARJ(ETA)?\.?\s*(\d|X|\*){4,}[\dX*\s]*/g, /\b\d{4}[*X]{4,}\d{0,4}\b/g, /[*X]{4,}\d{2,4}/g,
  /\b(RECIBO|ADEUDO|CARGO|DOMICILIACION|SEPA|CORE|B2B|COBRO)\b/g, /\b(TRANSFERENCIA|TRANSF\.?|TRF\.?|TRASPASO)\s+(A FAVOR DE|DE|A|RECIBIDA|EMITIDA|INMEDIATA|SEPA)?\b/g,
  /\bBIZUM\s+(ENVIADO|RECIBIDO|A|DE)?\b/g, /\b(FECHA|F\.?)\s*OPER\.?\b.*$/g, /\bREF[.:]?\s*\S+/g, /\b\d{2}[/.-]\d{2}([/.-]\d{2,4})?\b/g, /\b\d{2}:\d{2}\b/g,
  /\bES\d{2}[\dX\s]{10,}\b/g, /\b\d{5,}\b/g, /\bEUR\b|€/g, /[·|]/g,
];
const GENERIC = new Set(['', 'MOVIMIENTO', 'OPERACION', 'PAGO', 'COMPRA', 'VARIOS', 'CARGO', 'ABONO', 'EN', 'DE', 'A', 'SL', 'SA']);
function merchantOf(description) {
  let s = up(description).split('·')[0];
  for (const re of NOISE) s = s.replace(re, ' ');
  s = s.replace(/\b(WWW\.)?([A-Z0-9-]+)\.(COM|ES|NET|ORG|EU|IO|AI)\b\S*/g, '$2').replace(/[^A-Z0-9&'.\- ]+/g, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/^((A|DE|DEL|EN|PARA|POR|RECIBIDA|EMITIDA|ENVIADO|RECIBIDO|FAVOR)\s+)+/, ''); // «BIZUM ENVIADO A JUAN» → «JUAN»
  // Fuera códigos de tienda y ciudades pegadas al final («MERCADONA 0452 VALENCIA» → «MERCADONA»)
  const keep = [];
  for (const w of s.split(' ')) {
    if (!w || /^[.\-]+$/.test(w)) continue;
    if (/^\d+$/.test(w)) { if (keep.length) break; continue; }
    if (keep.length >= 4 || (keep.length >= 2 && /\.|^(HELP|WWW|ES|MADRID|BARCELONA|VALENCIA|SEVILLA)$/.test(w))) break;
    keep.push(w);
  }
  const name = keep.join(' ').replace(/\b(S\.?L\.?U?|S\.?A\.?U?)\.?$/, '').trim();
  if (GENERIC.has(name)) return '';
  return name.split(' ').map((w) => (w.length <= 3 && /^[A-Z]+$/.test(w) && !['BAR', 'DIA', 'BP'].includes(w) ? w : w[0] + w.slice(1).toLowerCase())).join(' ').slice(0, 60);
}
// Clave para reglas y duplicados: las dos primeras palabras útiles del comercio
function keyOf(description) {
  const w = norm(merchantOf(description) || description).split(' ').filter((x) => x.length > 1 && !/^\d+$/.test(x));
  return (w[0] && w[0].length >= 5 ? w.slice(0, 1) : w.slice(0, 2)).join(' ');
}

// ---------- Tipos de movimiento ----------
// sign: -1 solo cargos, 1 solo abonos, 0 ambos. stats: si cuenta como gasto/ingreso en las estadísticas
const TYPES = {
  expense: { label: 'Gasto', sign: -1 },
  card: { label: 'Compra con tarjeta', sign: -1 },
  bill: { label: 'Recibo domiciliado', sign: -1 },
  subscription: { label: 'Suscripción', sign: -1 },
  fee: { label: 'Comisión bancaria', sign: -1 },
  cash_withdrawal: { label: 'Retirada de efectivo', sign: -1 },
  transfer_out: { label: 'Transferencia a otra persona', sign: -1 },
  card_settlement: { label: 'Pago de tarjeta de crédito', sign: -1 },
  income: { label: 'Ingreso', sign: 1 },
  refund: { label: 'Devolución', sign: 1 },
  cash_deposit: { label: 'Ingreso de efectivo', sign: 1 },
  transfer: { label: 'Transferencia entre mis cuentas', sign: 0 },
  piggy: { label: 'Movimiento de hucha', sign: 0 },
};
const U = (s) => ' ' + up(s).replace(/[^A-Z0-9&%+]+/g, ' ').replace(/\s+/g, ' ').trim() + ' ';
const has = (txt, re) => re.test(txt);
function typeOf(description, amount, kindHint = '') {
  const t = U(`${description} ${kindHint}`);
  const out = amount < 0;
  if (out && has(t, / (LIQUIDACION|LIQ) (DE )?(LA )?TARJ| PAGO (DE )?(LA )?TARJETA (DE )?CREDITO| CARGO (DE )?(LA )?TARJETA (DE )?CREDITO| AMORTIZACION TARJETA| RECIBO TARJETA CREDITO| LIQUIDACION CREDITO/)) return 'card_settlement';
  if (out && has(t, / COMISION| COM MANT| CUOTA (ANUAL )?TARJETA| INTERESES DEUDORES| GASTOS (DE )?MANTENIMIENTO| COMISION DESCUBIERTO/)) return 'fee';
  if (out && has(t, / REINTEGRO| RETIRADA( DE)? EFECTIVO| RETIRADA CAJERO| DISPOSICION( DE)? EFECTIVO| CAJERO | ATM /)) return 'cash_withdrawal';
  if (!out && has(t, / INGRESO( EN)? EFECTIVO| INGRESO( EN)? CAJERO| IMPOSICION| DEPOSITO EFECTIVO/)) return 'cash_deposit';
  if (!out && has(t, / DEVOLUCION| REEMBOLSO| ANULACION| RETROCESION| REFUND | ABONO COMPRA/)) return 'refund';
  // Dinero que va a una hucha o vuelve de ella (Imagin, BBVA, ING, Openbank, Revolut…)
  if (has(t, / HUCHAS? | APARTADOS? | ESPACIOS? DE AHORRO| BOLSILLOS? | COFRE | VAULT | POCKET | META DE AHORRO| OBJETIVO DE AHORRO| REDONDEO| ROUND ?UP /)) return 'piggy';
  if (has(t, / TRASPASO| TRANSFERENCIA (ENTRE CUENTAS|PROPIA|INTERNA)| ENTRE MIS CUENTAS| CUENTA PROPIA| A CUENTA (DE )?AHORRO| DESDE CUENTA| A HUCHA| DE HUCHA| HUCHA | ESPACIO (DE )?AHORRO| APORTACION (A )?(OBJETIVO|HUCHA)/)) return 'transfer';
  if (out) {
    if (has(t, / BIZUM (ENVIADO|A) | TRANSFERENCIA (A FAVOR DE|EMITIDA|A) | TRANSF (EMITIDA|A FAVOR)| TRF (A|EMITIDA) /)) return 'transfer_out';
    if (has(t, / RECIBO| ADEUDO| DOMICILIA| SEPA | CARGO (DE )?RECIBO| DD /)) return 'bill';
    if (has(t, / COMPRA| TARJ| TJ | PAGO MOVIL| APPLE PAY| GOOGLE PAY| CONTACTLESS| POS | DEBIT CARD| CARD PAYMENT/)) return 'card';
    return 'expense';
  }
  return 'income';
}
// Persona o empresa al otro lado (transferencias, bizum, nóminas)
function counterpartyOf(description) {
  const t = up(description).replace(/\s+/g, ' ');
  const m = /(?:A FAVOR DE|BIZUM (?:ENVIADO A|RECIBIDO DE|A|DE)|TRANSFERENCIA (?:DE|A|RECIBIDA DE|EMITIDA A)|TRANSF\.? (?:DE|A)|ORDENANTE:?|BENEFICIARIO:?|NOMINA(?: DE)?|DE:)\s+([A-Z][A-Z .,&'-]{2,40})/.exec(t);
  if (!m) return '';
  return m[1].replace(/\b(CONCEPTO|REF|FECHA|S\.?L\.?|S\.?A\.?)\b.*$/, '').replace(/[.,\s]+$/, '').trim().split(' ').slice(0, 4).map((w) => w[0] + w.slice(1).toLowerCase()).join(' ');
}
const paymentMethodOf = (type, description) => {
  const t = up(description);
  if (/BIZUM/.test(t)) return 'bizum';
  return { card: 'tarjeta', bill: 'domiciliacion', subscription: /TARJ|COMPRA/.test(t) ? 'tarjeta' : 'domiciliacion', cash_withdrawal: 'efectivo', fee: 'otro', transfer_out: 'transferencia' }[type] || (/TRANSF|TRF/.test(t) ? 'transferencia' : null);
};

// ---------- Diccionario general de comercios y palabras (España) ----------
// Cada entrada: palabras (se buscan como palabras completas), categoría y subcategoría propuestas,
// nombres de categoría del usuario que encajan (por orden de preferencia) y, si hace falta, el tipo.
// Se puede ampliar o cambiar desde Ajustes → Clasificación (el diccionario del usuario tiene prioridad).
const W = (s) => s.split('|').map((x) => x.trim()).filter(Boolean);
const DICTIONARY = [
  // ----- Ingresos -----
  { id: 'nomina', words: W('NOMINA|NOMINAS|PAYROLL|SALARIO|PAGA EXTRA|ABONO NOMINA'), category: 'Ingresos por nómina', subcategory: 'Nómina', prefs: [], income: 'nomina' },
  { id: 'pension', words: W('PENSION|PRESTACION|SEPE|SUBSIDIO|INSS'), category: 'Ingresos', subcategory: 'Pensión o prestación', prefs: [], income: 'otros' },
  // ----- Comida -----
  { id: 'supermercado', words: W('MERCADONA|CARREFOUR|LIDL|ALDI|DIA|EROSKI|CONSUM|ALCAMPO|HIPERCOR|SUPERCOR|AHORRAMAS|BONPREU|BONAREA|CAPRABO|GADIS|FROIZ|MAS Y MAS|SUPERMERCADO|SUPERMERCADOS|SUPERMERCAT|CONDIS|SPAR|COVIRAN|LUPA|MAKRO|BM SUPERMERCADOS|EL ARBOL|SIMPLY|SUPECO|ALIMERKA|HIPERDINO|FAMILY CASH|COALIMENT|SORLI|DIA %|LA SIRENA|AMETLLER|VERITAS|ECOVERITAS|HIPERMERCADO|CASH FRESH|DEZA|VEGALSA|UNIDE|CASH IFA|GRUPO IFA|CLAREL|SUPERSOL|COVALCO|CHARTER|PRIMAPRIX|EL JAMON|LA PLAZA DE DIA|TUDESCO|MERCADONA ONLINE|CARREFOUR MARKET|CARREFOUR EXPRESS|ALCAMPO SUPERMERCADO|SUPERMERCADOS MASYMAS|HIBER|LUPA SUPERMERCADOS|EUROSPAR|GUISSONA|CAPRABO SUPERMERCATS|PROXIMITY|SUPER AMARA'), category: 'Supermercado', subcategory: 'Supermercado', prefs: ['supermercado', 'supermercados', 'alimentacion', 'compra'] },
  { id: 'tiendas-alimentacion', words: W('FRUTERIA|CARNICERIA|PANADERIA|PESCADERIA|FORN|HORNO|PASTELERIA|MERCADO MUNICIPAL|CHARCUTERIA|POLLERIA|ULTRAMARINOS|HERBORISTERIA|BODEGA|VINOTECA|QUESERIA|FRUTAS|PANIFICADORA|OBRADOR|CONFITERIA|BOMBONERIA|CASA AMETLLER|MERCAT'), category: 'Supermercado', subcategory: 'Tiendas de alimentación', prefs: ['supermercado', 'supermercados', 'alimentacion', 'compra'] },
  { id: 'domicilio', words: W('UBER EATS|UBEREATS|JUST EAT|JUSTEAT|GLOVO|DELIVEROO|TELEPIZZA|DOMINOS|DOMINO S|PAPA JOHNS|PAPA JOHN S|PIZZA HUT|TOO GOOD TO GO|LA NEVERA ROJA'), category: 'Comida a domicilio', subcategory: 'Pedidos a domicilio', prefs: ['comida a domicilio', 'domicilio', 'delivery', 'pedidos'] },
  { id: 'cafeterias', words: W('CAFETERIA|CAFE|CAFES|STARBUCKS|TIM HORTONS|COSTA COFFEE|CAFE DE INDIAS|GRANIER|PANS COMPANY|RODILLA|FIVE GUYS CAFE|DUNKIN|DUNKIN DONUTS|KRISPY KREME|LA MALLORQUINA|PANARIA|FARGGI|HELADERIA|LLAOLLAO|GRIDO|CHURRERIA|COFFEE|COFFEESHOP|CAFETERIA BAR|BUBBLE TEA|PASTISSERIA'), category: 'Cafeterías', subcategory: 'Café y desayunos', prefs: ['cafeterias', 'cafeteria', 'cafe', 'desayunos'] },
  { id: 'comida-rapida', words: W('BURGER KING|MCDONALDS|MC DONALDS|MCDONALD S|KFC|TGB|THE GOOD BURGER|FIVE GUYS|GOIKO|100 MONTADITOS|MONTADITOS|VIPS|FOSTERS HOLLYWOOD|FOSTER S|TACO BELL|SUBWAY|POPEYES|CARLS JR|BURGER|KEBAB|DONER|WOK|POKE|UDON|LIZARRAN|CERVECERIA 100 MONTADITOS|SANTAGLORIA|LA SURENA|PIZZERIA CARLO|TELEPI'), category: 'Restaurantes', subcategory: 'Comida rápida', prefs: ['restaurantes', 'restaurante', 'comer fuera'] },
  { id: 'restaurantes', words: W('RESTAURANTE|RESTAURANT|BAR|TABERNA|CERVECERIA|ASADOR|MESON|BRASERIA|PIZZERIA|SUSHI|TAPERIA|TAPAS|MARISQUERIA|ARROCERIA|SIDRERIA|BODEGUITA|GASTROBAR|TRATTORIA|RAMEN|TABERNA DEL ALABARDERO|LA TAGLIATELLA|GINOS|CASA PEPE|BAR RESTAURANTE|CHIRINGUITO|PUB|COCTELERIA|DISCOTECA|CANTINA|BRUNCH|CREPERIA|HAMBURGUESERIA|PARRILLA|STEAKHOUSE|BUFFET|COMEDOR|TABERNA EL|BAR EL|BAR LA|SUSHI SHOP|UDON ASIAN|MUERDE LA PASTA|CANTINA MARIACHI|TAGLIATELLA'), category: 'Restaurantes', subcategory: 'Restaurantes y bares', prefs: ['restaurantes', 'restaurante', 'comer fuera', 'bares'] },
  // ----- Transporte y coche -----
  { id: 'gasolina', words: W('REPSOL|CEPSA|MOEVE|BP|GALP|SHELL|PETRONOR|PLENOIL|BALLENOIL|PETROPRIX|GASOLINERA|ESTACION DE SERVICIO|ESTACION SERVICIO|CARBURANTE|CARBURANTES|AVIA|PETROCAT|DISA|LOW COST GAS|ES REPSOL|E S|GASEXPRESS|BONAREA GASOLINERA|ALCAMPO GASOLINERA|CARREFOUR GASOLINERA|ESERGUI|MEROIL|Q8|ESSO|TAMOIL|AGLA|IBERDOEX|CARGA ELECTRICA|ZUNDER|IONITY|TESLA SUPERCHARGER|ENDESA X WAY|WALLBOX'), category: 'Gasolina', subcategory: 'Combustible y recarga', prefs: ['gasolina', 'combustible', 'carburante'] },
  { id: 'transporte', words: W('RENFE|METRO|EMT|TMB|BLABLACAR|ALSA|AVANZA|IRYO|OUIGO|BICING|BONOMETRO|TARJETA TRANSPORTE|CRTM|FGC|EUSKOTREN|TRAM|TRANVIA|METRO DE MADRID|METRO BILBAO|METROVALENCIA|TUSSAM|EMT VALENCIA|AUVASA|TITSA|BIZKAIBUS|MONBUS|AUTOBUSES|AUTOBUS|FERROCARRILS|CERCANIAS|RODALIES|ABONO TRANSPORTE|TARJETA ABONO|MOVENTIS|SAGALES|DAIBUS|SOCIBUS|MONBUS|LIME|VOI|YEGO|ACCIONA MOTOSHARING|COOLTRA|MUVING|BICIMAD|VALENBISI|SEVICI'), category: 'Transporte público', subcategory: 'Metro, bus, tren y patinetes', prefs: ['transporte publico', 'transporte'] },
  { id: 'taxi', words: W('CABIFY|UBER|BOLT|FREENOW|FREE NOW|TAXI|RADIO TAXI|TELE TAXI|PIDETAXI|MYTAXI'), category: 'Taxi y VTC', subcategory: 'Taxi, Uber y Cabify', prefs: ['taxi y vtc', 'taxi', 'vtc', 'transporte'] },
  { id: 'coche', words: W('PARKING|APARCAMIENTO|AUTOPISTA|PEAJE|VIA T|ITV|TALLER|NEUMATICOS|NORAUTO|FEU VERT|MIDAS|EMPARK|TELPARK|SABA|DGT|LAVADO|ELPARKING|INDIGO|INTERPARKING|PARCLICK|EASYPARK|ZONA AZUL|ZONA SER|ABERTIS|AUDASA|AUTEMA|ACESA|AUMAR|RECAMBIOS|CONFORTAUTO|EUROMASTER|SPEEDY|AUTOCENTER|ELEFANTE AZUL|LAVACOCHES|CARWASH|CAR WASH|RECAUCHUTADOS|CHAPA Y PINTURA|RENTING|ALQUILER COCHE|EUROPCAR|HERTZ|SIXT|AVIS|ENTERPRISE RENT|GOLDCAR|CENTAURO|RECORD GO|OK MOBILITY|ZITY|SHARE NOW|WIBLE'), category: 'Coche', subcategory: 'Parking, peajes y taller', prefs: ['coche', 'vehiculo', 'vehiculos', 'motor'] },
  { id: 'viajes', words: W('VUELING|IBERIA|RYANAIR|AIR EUROPA|EASYJET|EDREAMS|LASTMINUTE|EXPEDIA|DESPEGAR|TRIVAGO|SKYSCANNER|BINTER|VOLOTEA|AIR NOSTRUM|IBERIA EXPRESS|WIZZ AIR|TRANSAVIA|LUFTHANSA|AIR FRANCE|KLM|BRITISH AIRWAYS|ITA AIRWAYS|AENA|AEROPUERTO|VIAJES EL CORTE INGLES|HALCON VIAJES|VIAJES ECUADOR|BARCELO VIAJES|LOGITRAVEL|DESTINIA|RUMBO|ATRAPALO VIAJES|BALEARIA|TRASMEDITERRANEA|FRED OLSEN|NAVIERA ARMAS|GNV|CRUCERO|COSTA CRUCEROS|MSC CRUCEROS|DUTY FREE'), category: 'Viajes', subcategory: 'Vuelos, barcos y agencias', prefs: ['viajes', 'vacaciones'] },
  { id: 'alojamiento', words: W('BOOKING|AIRBNB|HOTEL|HOTELES|HOSTAL|HOSTEL|APARTHOTEL|PARADOR|PARADORES|NH HOTELES|MELIA|BARCELO|RIU|IBEROSTAR|EUROSTARS|AC HOTELS|IBIS|NOVOTEL|HILTON|MARRIOTT|SERCOTEL|ILUNION|HOTUSA|VINCCI|H10|HOSPES|CASA RURAL|CAMPING|ALBERGUE|VRBO|HOMEAWAY|RENTALIA'), category: 'Viajes', subcategory: 'Alojamiento', prefs: ['viajes', 'vacaciones'] },
  // ----- Casa y facturas -----
  { id: 'vivienda', words: W('ALQUILER|HIPOTECA|PRESTAMO HIPOTECARIO|COMUNIDAD DE PROPIETARIOS|COMUNIDAD PROPIETARIOS|CUOTA COMUNIDAD|IBI|INMOBILIARIA|ARRENDAMIENTO|RENTA VIVIENDA|ADMINISTRADOR DE FINCAS|ADMINISTRACION DE FINCAS|FINCAS|IDEALISTA|FOTOCASA|HABITACLIA|ENALQUILER'), category: 'Vivienda', subcategory: 'Alquiler, hipoteca y comunidad', prefs: ['vivienda', 'casa', 'hogar', 'alquiler'] },
  { id: 'electricidad', words: W('ENDESA|IBERDROLA|NATURGY|REPSOL LUZ|REPSOL ELECTRICIDAD|TOTALENERGIES|TOTAL ENERGIES|HOLALUZ|OCTOPUS|OCTOPUS ENERGY|EDP|LUCERA|FACTOR ENERGIA|PODO|CURENERGIA|COMERCIALIZADORA REGULADA|BASER|NIBA|ENERGIA XXI|ELECTRICIDAD|LUZ|AUDAX|ALDRO|VIESGO|REGSITI|EDP COMERCIAL|ENERGIA NUFRI|SOM ENERGIA|GOIENER|ELECTRICA|FENIE ENERGIA|IMAGINA ENERGIA|LA LUZ|POWYS|ESCANDINAVA DE ELECTRICIDAD|GANA ENERGIA'), category: 'Electricidad', subcategory: 'Luz', prefs: ['electricidad', 'luz', 'energia'] },
  { id: 'agua-gas', words: W('AGUA|AGUAS|CANAL DE ISABEL II|CANAL ISABEL|AGBAR|AIGUES|AQUALIA|EMASESA|EMAYA|EMIVASA|AQUONA|GAS NATURAL|NEDGIA|BUTANO|NORTEGAS|MADRILENA RED DE GAS|AGUAS DE BARCELONA|EMACSA|EMASAGRA|EMUASA|HIDRALIA|GESTAGUA|AGUAS DE VALENCIA|CANARAGUA|AIGUES DE BARCELONA|REDEXIS|GAS BUTANO|REPSOL BUTANO|CEPSA GAS|BOMBONA'), category: 'Agua y gas', subcategory: 'Agua y gas', prefs: ['agua y gas', 'agua', 'gas', 'suministros'] },
  { id: 'telefonia', words: W('MOVISTAR|TELEFONICA|VODAFONE|ORANGE|YOIGO|MASMOVIL|MAS MOVIL|PEPEPHONE|DIGI|LOWI|JAZZTEL|SIMYO|O2|FINETWORK|AVATEL|EUSKALTEL|R CABLE|TELECABLE|ADAMO|GUUK|VIRGIN TELCO|PARLEM|LYCAMOBILE|LEBARA|HITS MOBILE|SWEEPHONE|AMENA|EMBOU|ONO|TELEFONIA|FIBRA'), category: 'Telefonía e internet', subcategory: 'Móvil y fibra', prefs: ['telefonia e internet', 'telefonia', 'internet', 'telefono', 'movil'] },
  { id: 'suscripciones', words: W('NETFLIX|SPOTIFY|HBO|HBOMAX|HBO MAX|MAX COM|DISNEY|DISNEY PLUS|PRIME VIDEO|AMAZON PRIME|PRIMEVIDEO|APPLE COM BILL|APPLE COM|ITUNES|ICLOUD|YOUTUBE PREMIUM|YOUTUBE|DAZN|FILMIN|MOVISTAR PLUS|PATREON|OPENAI|CHATGPT|ANTHROPIC|CLAUDE AI|MICROSOFT 365|XBOX|PLAYSTATION|PLAYSTATION NETWORK|NINTENDO|AUDIBLE|KINDLE UNLIMITED|GOOGLE ONE|GOOGLE PLAY|GOOGLE STORAGE|ADOBE|CANVA|DROPBOX|NOTION|LINKEDIN PREMIUM|TINDER|BUMBLE|DUOLINGO|STORYTEL|SKYSHOWTIME|ATRESPLAYER|MITELE PLUS|RAKUTEN TV|PLEX|TWITCH|DEEZER|TIDAL|APPLE MUSIC|APPLE TV|APPLE ONE|GITHUB|ONLYFANS|STRAVA|CALM|HEADSPACE|NORDVPN|EXPRESSVPN|1PASSWORD|MCAFEE|NORTON|KASPERSKY'), category: 'Suscripciones', subcategory: 'Plataformas y apps', prefs: ['suscripciones', 'suscripcion', 'streaming'], type: 'subscription' },
  // ----- Salud y cuidado -----
  { id: 'farmacia', words: W('FARMACIA|PARAFARMACIA|FARMACIAS|FARMACIA LDO|FARMACIA LDA|DOCMORRIS|PROMOFARMA|ATIDA|FARMAVAZQUEZ|DOSFARMA|FARMACIA ONLINE'), category: 'Farmacia', subcategory: 'Farmacia', prefs: ['farmacia', 'medicamentos'] },
  { id: 'optica', words: W('OPTICA|GENERAL OPTICA|MULTIOPTICAS|ALAIN AFFLELOU|OPTICALIA|SOL Y SOMBRA|HANSEN|VISIONLAB|FEDEROPTICOS|CRISTALENSAS|SOLOPTICAL|MISTER SPEX|LENTILLAS'), category: 'Óptica', subcategory: 'Gafas y lentillas', prefs: ['optica', 'gafas', 'salud'] },
  { id: 'salud', words: W('CLINICA|DENTAL|DENTISTA|HOSPITAL|SANITAS|ADESLAS|DKV|ASISA|QUIRON|QUIRONSALUD|VITHAS|HM HOSPITALES|FISIOTERAPIA|FISIO|PSICOLOGO|PSICOLOGIA|LABORATORIO|MEDICO|PODOLOGO|VITALDENT|DENTIX|CLINICA DENTAL|ODONTOLOGIA|ORTODONCIA|POLICLINICA|CENTRO MEDICO|NUTRICIONISTA|LOGOPEDA|OSTEOPATA|GINECOLOGO|PEDIATRA|DERMATOLOGO|ANALISIS CLINICOS|SYNLAB|MEGALAB|UNILABS|AUDIOLOGO|GAES|AUDIFONOS|DOCTORALIA|MAPFRE SALUD|CIGNA|IMQ|MUTUALIDAD'), category: 'Salud', subcategory: 'Médicos, dentista y clínicas', prefs: ['salud', 'medico', 'medicos', 'sanidad'] },
  { id: 'belleza', words: W('PELUQUERIA|PELUQUERO|BARBERIA|BARBER|ESTETICA|CENTRO DE ESTETICA|SALON DE BELLEZA|MANICURA|UNAS|NAILS|DEPILACION|DEPILACION LASER|NO MAS VELLO|CORPORACION DERMOESTETICA|SPA|MASAJE|MASAJES|DRUNI|PRIMOR|SEPHORA|DOUGLAS|KIKO|PERFUMERIA|PERFUMERIAS|MARVIMUNDO|ARENAL|BODYBELL|LOOKFANTASTIC|NOTINO|THE BODY SHOP|LUSH|RITUALS|YVES ROCHER|MAC COSMETICS|MERCADONA PERFUMERIA|TATUAJE|TATTOO|PIERCING|LLONGUERAS|MARCO ALDANY|JEAN LOUIS DAVID|PROVOST|TONI GUY|CLAUDIA ACADEMY'), category: 'Belleza y cuidado personal', subcategory: 'Peluquería, estética y perfumería', prefs: ['belleza y cuidado personal', 'belleza', 'cuidado personal', 'peluqueria', 'estetica'] },
  // ----- Compras -----
  { id: 'ropa', words: W('ZARA|INDITEX|PRIMARK|H&M|H M|MANGO|PULL&BEAR|PULL BEAR|BERSHKA|STRADIVARIUS|LEFTIES|SPRINGFIELD|CORTEFIEL|MASSIMO DUTTI|OYSHO|UNIQLO|SHEIN|KIABI|C&A|ZAPATERIA|ZALANDO|ASOS|DESIGUAL|TENDAM|WOMEN SECRET|WOMENSECRET|PEDRO DEL HIERRO|SFERA|TEZENIS|CALZEDONIA|INTIMISSIMI|GUESS|LEVIS|TOMMY HILFIGER|CALVIN KLEIN|LACOSTE|TIMBERLAND|VANS|CONVERSE|SKECHERS|GEOX|CAMPER|PIKOLINOS|MARYPAZ|DEICHMANN|MERKAL|TEMPE|SCALPERS|EL GANSO|SILBON|MISAKO|PARFOIS|UTERQUE|BIMBA Y LOLA|TOUS|PANDORA|SWAROVSKI|VINTED|ABOUT YOU|PRIVALIA|VENTEPRIVEE|SHOWROOMPRIVE|OKAYSHO|COLUMBIA|THE NORTH FACE|QUIKSILVER|ROXY|BENETTON|NAME IT|MAYORAL|BOBOLI|TUC TUC|OKAIDI|VERTBAUDET'), category: 'Ropa y calzado', subcategory: 'Ropa, calzado y complementos', prefs: ['ropa y calzado', 'ropa', 'moda', 'calzado'] },
  { id: 'tecnologia', words: W('PCCOMPONENTES|MEDIA MARKT|MEDIAMARKT|WORTEN|APPLE STORE|XIAOMI|FNAC|BACKMARKET|BACK MARKET|K TUIN|KTUIN|PHONE HOUSE|THE PHONE HOUSE|SAMSUNG|COOLMOD|ALTERNATE|LDLC|EURONICS|MILAR|IDEAL ELECTRO|BOULANGER|DELL|LENOVO|HP STORE|LOGITECH|GOOGLE STORE|ONEPLUS|HUAWEI|CASH CONVERTERS|CEX|MI STORE|APPLE COM ES|APPLE ONLINE STORE'), category: 'Tecnología', subcategory: 'Electrónica e informática', prefs: ['tecnologia', 'electronica', 'informatica'] },
  { id: 'hogar', words: W('IKEA|LEROY MERLIN|BRICOMART|BRICO DEPOT|BAUHAUS|AKI|FERRETERIA|CONFORAMA|JYSK|MAISONS DU MONDE|ZARA HOME|H&M HOME|H M HOME|KAVEHOME|KAVE HOME|SKLUM|EL MUEBLE|MUEBLES|COLCHONERIA|COLCHON|PIKOLIN|TIENDAS MIRO|SATURN|BAZAR|MENAJE|CASA VIVA|TIGER|FLYING TIGER|ACTION|NORMAL|ALE HOP|TODO A 100|DROGUERIA|LIMPIEZA|TINTORERIA|LAVANDERIA|CERRAJERO|FONTANERO|ELECTRICISTA|PINTOR|JARDINERIA|VIVERO|VIVEROS|VERDECORA|AGROCENTER|MERCADILLO'), category: 'Hogar y bricolaje', subcategory: 'Muebles, decoración y bricolaje', prefs: ['hogar y bricolaje', 'hogar', 'casa', 'bricolaje'] },
  { id: 'libros', words: W('LIBRERIA|CASA DEL LIBRO|LA CENTRAL|ABACUS|PAPELERIA|PAPELERIAS|EL CORTE INGLES LIBROS|AMAZON KINDLE|KINDLE|KOBO|TODOCOLECCION|COMICS|NORMA COMICS|PLANETA|ESPASA|FNAC LIBROS|LECTURAS|PRENSA'), category: 'Libros y papelería', subcategory: 'Libros, prensa y papelería', prefs: ['libros y papeleria', 'libros', 'papeleria', 'lectura'] },
  { id: 'ninos', words: W('JUGUETERIA|JUGUETES|TOYS R US|JUGUETTOS|IMAGINARIUM|PRENATAL|DISNEY STORE|LEGO|DIDACTICOS|CHICCO|BEBE|BEBES|PANALES|DODOT|TOYPLANET|POQUITO|EL CORTE INGLES JUGUETES|SMYTHS'), category: 'Niños', subcategory: 'Juguetes y bebé', prefs: ['ninos', 'hijos', 'bebe', 'juguetes'] },
  { id: 'compras', words: W('AMAZON|AMZN|AMAZON ES|AMAZON MKTPLACE|AMAZON EU|AMZN MKTP|EL CORTE INGLES|CORTE INGLES|ALIEXPRESS|WALLAPOP|TEMU|ETSY|MIRAVIA|EBAY|CARREFOUR ONLINE|LA REDOUTE|GROUPON|WISH|JOOM|MANOMANO|CDISCOUNT|BACKMARKET ONLINE|ALMACENES|GRANDES ALMACENES|OUTLET|CENTRO COMERCIAL|EL CORTE INGLES SA'), category: 'Compras', subcategory: 'Compras online y grandes almacenes', prefs: ['compras', 'compras online', 'shopping'] },
  // ----- Ocio -----
  { id: 'deporte', words: W('GIMNASIO|BASIC FIT|BASICFIT|MCFIT|MC FIT|GO FIT|GOFIT|ALTAFIT|VIVAGYM|DREAMFIT|SMARTFIT|SMART FIT|ANYTIME FITNESS|DIR|PADEL|PISCINA|POLIDEPORTIVO|DECATHLON|SPRINTER|JD SPORTS|FOOT LOCKER|FORUM SPORT|INTERSPORT|DEPORVILLAGE|TRADEINN|BARRABES|SPORT ZONE|NIKE|ADIDAS|PUMA|ASICS|NEW BALANCE|PLAYTOMIC|CROSSFIT|YOGA|PILATES|ESCUELA DE SURF|ESTACION DE ESQUI|FORFAIT|SIERRA NEVADA|BAQUEIRA|GOLF|CLUB DE TENIS|CLUB DEPORTIVO|CARRERA POPULAR|INSCRIPCION CARRERA|FITNESS|SPORTS CLUB|METROPOLITAN|HOLMES PLACE|O2 CENTRO WELLNESS|SIDI SALUD|SYNERGYM|URBAN FITNESS|FITNESS PARK|BIG FIT|ARENA PADEL'), category: 'Deporte', subcategory: 'Gimnasio y material deportivo', prefs: ['deporte', 'deportes', 'gimnasio', 'fitness'] },
  { id: 'videojuegos', words: W('STEAM|STEAMPOWERED|VALVE|EPIC GAMES|GAME STORES|GAME ESPANA|INSTANT GAMING|ENEBA|G2A|HUMBLE BUNDLE|GOG COM|BLIZZARD|RIOT GAMES|EA GAMES|ELECTRONIC ARTS|UBISOFT|ROBLOX|FORTNITE|SUPERCELL|NINTENDO ESHOP|PLAYSTATION STORE|XBOX STORE|MICROSOFT STORE|MINECRAFT|ACTIVISION|ROCKSTAR|BATTLE NET'), category: 'Videojuegos', subcategory: 'Juegos y tiendas', prefs: ['videojuegos', 'juegos', 'gaming'] },
  { id: 'ocio', words: W('CINE|CINES|CINESA|YELMO|KINEPOLIS|OCINE|TEATRO|TICKETMASTER|ENTRADAS|ATRAPALO|MUSEO|CONCIERTO|PARQUE|BOLERA|ENTRADAS COM|EL CORTE INGLES ENTRADAS|TAQUILLA|TICKETEA|EVENTBRITE|FEVER|DICE FM|WEGOW|SEE TICKETS|PORTAVENTURA|PARQUE WARNER|WARNER|TERRA MITICA|ISLA MAGICA|FAUNIA|ZOO|ACUARIO|OCEANOGRAFIC|AQUOPOLIS|SIAM PARK|LORO PARQUE|SELWO|BIOPARC|SCAPE ROOM|ESCAPE ROOM|KARTING|LASER TAG|PAINTBALL|KARAOKE|SALA DE FIESTAS|FESTIVAL|MAD COOL|PRIMAVERA SOUND|SONAR|ARENAL SOUND|EXPOSICION|AUDITORIO|FILMOTECA|PALACIO DE CONGRESOS|PLANETARIO'), category: 'Ocio y cultura', subcategory: 'Cine, teatro, conciertos y planes', prefs: ['ocio y cultura', 'ocio', 'cultura', 'entretenimiento'] },
  { id: 'apuestas', words: W('LOTERIA|LOTERIAS|LOTERIAS Y APUESTAS|LAE|SELAE|ONCE|PRIMITIVA|EUROMILLONES|BONOLOTO|QUINIELA|ADMINISTRACION DE LOTERIAS|BET365|CODERE|SPORTIUM|BWIN|WILLIAM HILL|LUCKIA|BETFAIR|POKERSTARS|888|RETABET|KIROLBET|MARCA APUESTAS|PAF|LEOVEGAS|CASINO BARCELONA|CASINO GRAN MADRID|BINGO|APUESTAS'), category: 'Apuestas y loterías', subcategory: 'Lotería y apuestas', prefs: ['apuestas y loterias', 'loterias', 'loteria', 'apuestas'] },
  { id: 'tabaco', words: W('ESTANCO|EXPENDEDURIA|EXPENDEDURIA DE TABACO|TABACOS|TABACO|TABAC|LOGISTA|VAPER|VAPEO|CIGARRILLO ELECTRONICO|IQOS'), category: 'Tabaco', subcategory: 'Estanco', prefs: ['tabaco', 'estanco'] },
  // ----- Otros gastos -----
  { id: 'veterinario', words: W('VETERINARIO|VETERINARIA|CLINICA VETERINARIA|KIWOKO|TIENDANIMAL|ZOOPLUS|MISCOTA|ANIMALIS|TIENDA DE MASCOTAS|PELUQUERIA CANINA|AGROCENTRO MASCOTAS|BITIBA|HOSPITAL VETERINARIO|CENTRO VETERINARIO'), category: 'Mascotas', subcategory: 'Veterinario y tienda', prefs: ['mascotas', 'mascota', 'animales', 'perro', 'gato'] },
  { id: 'educacion', words: W('COLEGIO|ACADEMIA|UNIVERSIDAD|UNIVERSITAT|MATRICULA|ESCUELA|GUARDERIA|ESCOLA|UDEMY|COURSERA|DOMESTIKA|FORMACION|AUTOESCUELA|UNED|UOC|UNIR|INSTITUTO|CEIP|ESCUELA INFANTIL|ESCOLA BRESSOL|AMPA|COMEDOR ESCOLAR|EXTRAESCOLARES|ACADEMIA DE INGLES|KUMON|BRITISH COUNCIL|CAMBRIDGE|EF EDUCATION|PLATZI|OPENWEBINARS|CURSO|CURSOS|OPOSICIONES'), category: 'Educación', subcategory: 'Estudios y cursos', prefs: ['educacion', 'formacion', 'estudios', 'colegio'] },
  { id: 'seguros', words: W('SEGURO|SEGUROS|MAPFRE|MUTUA MADRILENA|MUTUA|LINEA DIRECTA|ALLIANZ|AXA|GENERALI|SANTALUCIA|OCASO|REALE|PELAYO|VERTI|RACE|ZURICH|HELVETIA|CASER|LIBERTY|OCCIDENT|CATALANA OCCIDENTE|DIRECT SEGUROS|QUALITAS|NATIONALE NEDERLANDEN|VIDACAIXA|SEGURCAIXA|BBVA SEGUROS|SANTANDER SEGUROS|FIATC|PLUS ULTRA|SURNE|ASEGURADORA|POLIZA'), category: 'Seguros', subcategory: 'Seguros', prefs: ['seguros', 'seguro'] },
  { id: 'impuestos', words: W('AEAT|AGENCIA TRIBUTARIA|HACIENDA|AYUNTAMIENTO|AJUNTAMENT|TASA|TASAS|IMPUESTO|SEGURIDAD SOCIAL|SEG SOCIAL|TGSS|CUOTA AUTONOMO|MULTA|DIPUTACION|GENERALITAT|JUNTA DE|GOBIERNO DE|COMUNIDAD DE MADRID|DGT MULTA|TRAFICO|REGISTRO CIVIL|REGISTRO DE LA PROPIEDAD|NOTARIA|NOTARIO|GESTORIA|TASA BASURAS|IVTM|IMPUESTO CIRCULACION|PLUSVALIA|MODELO 303|MODELO 130|IRPF'), category: 'Impuestos y tasas', subcategory: 'Impuestos, tasas y multas', prefs: ['impuestos y tasas', 'impuestos', 'tasas', 'administracion'] },
  { id: 'donaciones', words: W('CRUZ ROJA|UNICEF|CARITAS|MEDICOS SIN FRONTERAS|MSF|ACNUR|SAVE THE CHILDREN|GREENPEACE|WWF|INTERMON|OXFAM|ALDEAS INFANTILES|AYUDA EN ACCION|MANOS UNIDAS|AMNISTIA INTERNACIONAL|PLAN INTERNATIONAL|WORLD VISION|FUNDACION VICENTE FERRER|BANCO DE ALIMENTOS|AECC|ASOCIACION ESPANOLA CONTRA EL CANCER|DONACION|DONATIVO|ONG|FUNDACION|PARROQUIA|IGLESIA|CROWDFUNDING|GOFUNDME|KICKSTARTER|VERKAMI'), category: 'Donaciones', subcategory: 'ONG y donativos', prefs: ['donaciones', 'donativos', 'ong', 'solidaridad'] },
  { id: 'comisiones', words: W('COMISION|COMISIONES|INTERESES DEUDORES|CUOTA TARJETA|CUOTA ANUAL TARJETA|MANTENIMIENTO CUENTA|COMISION MANTENIMIENTO|COMISION DESCUBIERTO|COMISION TRANSFERENCIA|GASTOS DE CORREO|COMISION CAMBIO DIVISA|COMISION RETIRADA'), category: 'Comisiones bancarias', subcategory: 'Comisiones', prefs: ['comisiones bancarias', 'comisiones', 'banco', 'gastos bancarios'], type: 'fee' },
  { id: 'efectivo', words: W('REINTEGRO|RETIRADA EFECTIVO|RETIRADA DE EFECTIVO|CAJERO|DISPOSICION EFECTIVO'), category: 'Efectivo', subcategory: 'Retirada de efectivo', prefs: ['efectivo'], type: 'cash_withdrawal' },
];
// Icono y color de cada categoría cuando la app la crea sola
const CATEGORY_STYLE = {
  'Supermercado': ['shopping-cart', '#16a34a'], 'Restaurantes': ['utensils', '#f97316'], 'Cafeterías': ['coffee', '#a16207'], 'Comida a domicilio': ['pizza', '#ea580c'],
  'Gasolina': ['fuel', '#dc2626'], 'Transporte público': ['train-front', '#2563eb'], 'Taxi y VTC': ['map-pin', '#0284c7'], 'Coche': ['car', '#1d4ed8'],
  'Viajes': ['plane', '#0891b2'], 'Vivienda': ['house', '#9333ea'], 'Electricidad': ['zap', '#ca8a04'], 'Agua y gas': ['droplets', '#0ea5e9'],
  'Telefonía e internet': ['wifi', '#6366f1'], 'Suscripciones': ['tv', '#db2777'], 'Farmacia': ['pill', '#e11d48'], 'Óptica': ['glasses', '#7c3aed'],
  'Salud': ['stethoscope', '#dc2626'], 'Belleza y cuidado personal': ['scissors', '#ec4899'], 'Ropa y calzado': ['shirt', '#8b5cf6'], 'Tecnología': ['laptop', '#475569'],
  'Hogar y bricolaje': ['hammer', '#b45309'], 'Libros y papelería': ['book-open', '#0f766e'], 'Niños': ['baby', '#f472b6'], 'Compras': ['shopping-bag', '#7c3aed'],
  'Deporte': ['dumbbell', '#059669'], 'Videojuegos': ['gamepad-2', '#4f46e5'], 'Ocio y cultura': ['ticket', '#0891b2'], 'Apuestas y loterías': ['coins', '#b91c1c'],
  'Tabaco': ['flame', '#78716c'], 'Mascotas': ['paw-print', '#a16207'], 'Educación': ['graduation-cap', '#2563eb'], 'Seguros': ['shield', '#0369a1'],
  'Impuestos y tasas': ['landmark', '#334155'], 'Donaciones': ['heart', '#e11d48'], 'Comisiones bancarias': ['percent', '#64748b'], 'Efectivo': ['banknote', '#15803d'],
};
// Código de comercio (MCC) que el banco envía con los pagos con tarjeta → grupo del diccionario.
// Es la categoría que la red de tarjetas (Visa, Mastercard) asigna al comercio, así que sirve aunque el nombre no se reconozca.
const MCC = {};
const mcc = (id, codes) => { for (const c of codes) MCC[String(c)] = id; };
mcc('supermercado', [5411, 5300, 5422, 5441, 5451, 5462, 5499]);
mcc('restaurantes', [5812, 5813]);
mcc('comida-rapida', [5814]);
mcc('gasolina', [5541, 5542, 5983, 5552]);
mcc('transporte', [4111, 4112, 4131, 4789]);
mcc('taxi', [4121]);
mcc('coche', [7523, 4784, 7531, 7534, 7535, 7538, 7542, 7549, 5531, 5532, 5533, 7512, 7513, 7519]);
mcc('viajes', [4511, 4411, 4722, 4582]);
for (let c = 3000; c <= 3299; c++) MCC[String(c)] = 'viajes'; // aerolíneas
mcc('alojamiento', [7011, 7012, 7032, 7033]);
for (let c = 3501; c <= 3999; c++) MCC[String(c)] = 'alojamiento'; // cadenas hoteleras
for (let c = 3351; c <= 3500; c++) MCC[String(c)] = 'coche'; // alquiler de coches
mcc('electricidad', [4900]);
mcc('telefonia', [4812, 4814, 4816]);
mcc('suscripciones', [4899, 5815, 5817, 5818, 5968]);
mcc('farmacia', [5912, 5122]);
mcc('optica', [8043, 5976]);
mcc('salud', [8011, 8021, 8031, 8041, 8042, 8049, 8050, 8062, 8071, 8099]);
mcc('belleza', [7230, 7297, 7298, 5977]);
mcc('ropa', [5611, 5621, 5631, 5641, 5651, 5655, 5661, 5681, 5691, 5697, 5698, 5699, 5944, 5948, 7296]);
mcc('tecnologia', [5732, 5734, 5045, 5946, 5722, 7372, 7379]);
mcc('hogar', [5200, 5211, 5231, 5251, 5261, 5712, 5713, 5714, 5718, 5719, 5021, 5039, 5193, 5992, 7210, 7211, 7216, 7217, 1520, 1711, 1731, 1740, 1750, 1761, 1771, 1799]);
mcc('libros', [5942, 5943, 5994, 5192, 2741]);
mcc('ninos', [5945, 5641]);
mcc('compras', [5311, 5310, 5331, 5399, 5964, 5965, 5969, 5262]);
mcc('deporte', [7997, 7941, 5941, 5940, 7992]);
mcc('videojuegos', [5816, 7993]);
mcc('ocio', [7832, 7841, 7922, 7929, 7991, 7996, 7998, 7999, 7933, 5733]);
mcc('apuestas', [7995, 7800, 7801, 7802]);
mcc('tabaco', [5993]);
mcc('veterinario', [742, '0742', 5995]);
mcc('educacion', [8211, 8220, 8241, 8244, 8249, 8299, 8351]);
mcc('seguros', [6300, 6381, 5960]);
mcc('impuestos', [9311, 9222, 9223, 9399, 9402, 9405]);
mcc('donaciones', [8398, 8661]);
mcc('efectivo', [6010, 6011]);
// Códigos demasiado genéricos (tiendas varias, servicios): se usan, pero quedan para revisar
const MCC_GENERIC = new Set(['5999', '5399', '5331', '7299', '8999', '7399', '5964', '5969', '4900', '5300']);
const ENTRY_BY_ID = new Map(DICTIONARY.map((e) => [e.id, e]));
// Pone cada palabra en forma comparable (mayúsculas, sin tildes, sin signos)
const wordKey = (w) => U(w).trim();
function matchWords(text, words) {
  let best = null;
  for (const w of words) {
    const k = wordKey(w);
    if (k && text.includes(` ${k} `) && (!best || k.length > best.length)) best = k;
  }
  return best;
}

// ---------- Confianza ----------
// Medida con scripts/calibrar-clasificacion.js sobre test/fixtures/clasificacion-control.json (66 movimientos que
// NO se usan para ajustar el diccionario). Resultado: 56/56 aciertos del diccionario. Con 0 fallos en 56 casos,
// la precisión real es ≥ 94,6 % con un 95 % de seguridad (regla de tres: 1 − 3/56), así que se usa 0,94 y no 1.
// Ojo: ese conjunto lo he escrito yo imitando extractos reales; con tus movimientos reales puede ser algo menor.
// 30/11/2026: categorías más concretas (Supermercado, Farmacia, Cafeterías…) y cientos de comercios nuevos. Los dos conjuntos
// anteriores se han puesto al día con los nombres nuevos (mismo comercio, categoría más concreta) y dan 57/57 en el control.
// Para los comercios nuevos hay un tercer conjunto (clasificacion-control-2.json, 58 movimientos) escrito antes de medir y sin
// ajustar el diccionario después: 54/54 aciertos. Con 0 fallos en 54 casos el límite inferior es 1 − 3/54 ≈ 0,944, así que 0,94
// sigue siendo prudente. Los tres conjuntos los he escrito yo: con tus movimientos reales la precisión puede ser algo menor.
// Las coincidencias por palabras de 3 letras o menos (BAR, DIA, BP…) solo tienen 3 casos: se dejan en «revisar».
const CONFIDENCE = {
  rule: 0.97, // tu regla: la decisión es tuya (solo falla si la regla es demasiado amplia)
  history: 0.9, // has clasificado igual ese comercio al menos 2 veces y sin dudas (≥75 %)
  userDictionary: 0.92,
  dictionary: 0.94, // diccionario general, límite inferior medido en el conjunto de control
  dictionaryLoose: 0.7, // palabra corta y ambigua: se clasifica pero se marca para revisar
  // Código de comercio (MCC) del banco: lo asigna la red de tarjetas a cada comercio. No está calibrado con datos reales
  // (el conjunto de prueba no trae MCC): 0,86 es una estimación prudente, apenas por encima del umbral automático.
  mcc: 0.86,
  mccGeneric: 0.65, // códigos de «tiendas varias» o «servicios»: se clasifica pero se revisa
  ai: 0.7, // IA: siempre se revisa
  income: 0.9,
  typeOnly: 0.6,
  unknown: 0.2,
};
const HIGH = 0.85, MEDIUM = 0.6;
const reviewState = (c) => (c >= HIGH ? 'auto' : c >= MEDIUM ? 'review' : 'pending');

const catNorm = (s) => norm(s).replace(/\s+/g, ' ');
function matchCategory(cats, prefs) {
  for (const p of prefs) {
    const c = cats.find((x) => catNorm(x.name) === p) || (p.length >= 5 && cats.find((x) => catNorm(x.name).startsWith(p))) || cats.find((x) => catNorm(x.name).split(' ').includes(p));
    if (c) return c;
  }
  return null;
}

/**
 * Contexto del usuario para clasificar (se construye una vez por lote).
 * rules: [{match:'merchant'|'contains'|'counterparty', pattern, categoryId, subcategory, type, incomeSource}]
 * dictionary: entradas propias [{words, categoryId, subcategory, type, overrides, disabled}]
 * history: Map(clave de comercio → categoryId) con al menos 2 movimientos coincidentes
 */
function buildContext({ cats = [], rules = [], dictionary = [], history = new Map() } = {}) {
  const disabled = new Set(dictionary.filter((d) => d.disabled && d.overrides).map((d) => d.overrides));
  const overridden = new Map(dictionary.filter((d) => !d.disabled && d.overrides).map((d) => [d.overrides, d]));
  return { cats, rules, own: dictionary.filter((d) => !d.disabled && !d.overrides && d.words?.length), disabled, overridden, history };
}

function ruleMatches(r, { key, text, counterparty }) {
  const p = wordKey(r.pattern || r.key || '');
  if (!p) return false;
  if ((r.match || 'merchant') === 'merchant') return norm(key) === norm(r.pattern || r.key) || text.startsWith(` ${p} `) || text.includes(` ${p} `) && p.split(' ').length > 1;
  if (r.match === 'contains') return text.includes(` ${p} `);
  if (r.match === 'counterparty') return !!counterparty && wordKey(counterparty).includes(p);
  return false;
}
const typeFits = (type, amount) => type && TYPES[type] && (TYPES[type].sign === 0 || TYPES[type].sign === Math.sign(amount));

/**
 * Clasifica un movimiento { description, amount (+/−), kindHint?, bankCategory? }.
 * Devuelve { merchant, key, counterparty, type, categoryId, suggestedCategory, subcategory, incomeSource,
 *            rule (texto: qué lo ha clasificado), source, confidence (0-1), review ('auto'|'review'|'pending'), reason }
 */
function classify(row, ctx) {
  const description = String(row.description || '');
  const merchant = merchantOf(description);
  const key = keyOf(description);
  const counterparty = counterpartyOf(description);
  const text = U(`${description} ${row.bankCategory || ''}`);
  let type = typeOf(description, row.amount, row.kindHint);
  const base = { merchant, key, counterparty, type, categoryId: null, suggestedCategory: '', subcategory: '', incomeSource: null };
  const done = (o) => {
    const confidence = o.confidence;
    return { ...base, ...o, review: reviewState(confidence), reason: o.reason || o.rule };
  };

  // 1) Reglas del usuario (prioridad máxima). Si dos reglas se contradicen, se pide revisión.
  const hits = ctx.rules.filter((r) => ruleMatches(r, { key, text, counterparty }));
  if (hits.length) {
    const cats = new Set(hits.map((r) => r.categoryId || '').filter(Boolean));
    const r = hits.sort((a, b) => (b.match === 'merchant') - (a.match === 'merchant') || (b.updatedAt || '').localeCompare(a.updatedAt || ''))[0];
    const cat = r.categoryId && ctx.cats.find((c) => c.id === r.categoryId);
    const t = typeFits(r.type, row.amount) ? r.type : type;
    const label = r.match === 'contains' ? `Tu regla: contiene «${r.pattern}»` : r.match === 'counterparty' ? `Tu regla: de/para «${r.pattern}»` : `Tu regla para ${merchant || r.pattern || r.key}`;
    if (cats.size > 1) return done({ type: t, categoryId: cat ? cat.id : null, subcategory: r.subcategory || '', incomeSource: r.incomeSource || null, rule: 'Reglas contradictorias', source: 'rule', confidence: 0.6, reason: 'Hay varias reglas tuyas que no coinciden: revísalo' });
    return done({ type: t, categoryId: cat ? cat.id : null, subcategory: r.subcategory || '', incomeSource: r.incomeSource || null, rule: label, source: 'rule', confidence: CONFIDENCE.rule });
  }

  // 2) Ingresos: no llevan categoría de gasto, pero sí origen (nómina, prestación…)
  if (row.amount > 0 && ['income', 'cash_deposit', 'transfer'].includes(type)) {
    const e = ['nomina', 'pension'].map((id) => ENTRY_BY_ID.get(id)).find((x) => !ctx.disabled.has(x.id) && matchWords(text, x.words));
    if (e) return done({ type, subcategory: e.subcategory, incomeSource: e.income, rule: `Diccionario: ${e.category}`, source: 'dictionary', confidence: CONFIDENCE.income });
    return done({ type, rule: type === 'income' ? 'Abono en cuenta' : TYPES[type].label, source: 'type', confidence: type === 'income' ? 0.75 : CONFIDENCE.income, reason: counterparty ? `Ingreso de ${counterparty}` : '' });
  }

  // 3) Tu historial: si ya has clasificado igual ese comercio
  const hist = key && ctx.history.get(key);
  if (hist && ctx.cats.some((c) => c.id === hist)) return done({ categoryId: hist, rule: 'Como tus otros movimientos de este comercio', source: 'history', confidence: CONFIDENCE.history });

  // 4) Tu diccionario (palabras añadidas en Ajustes)
  for (const d of ctx.own) {
    if (matchWords(text, d.words)) {
      const cat = ctx.cats.find((c) => c.id === d.categoryId);
      return done({ type: typeFits(d.type, row.amount) ? d.type : type, categoryId: cat ? cat.id : null, subcategory: d.subcategory || '', rule: `Tu diccionario: ${d.words.slice(0, 3).join(', ')}`, source: 'userDictionary', confidence: CONFIDENCE.userDictionary });
    }
  }

  // 5) Diccionario general (con tus cambios de categoría, si has editado alguna entrada)
  let best = null;
  for (const e of DICTIONARY) {
    if (e.income || ctx.disabled.has(e.id)) continue;
    const w = matchWords(text, e.words);
    if (w && (!best || w.length > best.w.length)) best = { e, w };
  }
  // Código de comercio (MCC) que manda el banco con los pagos con tarjeta
  const code = row.mcc != null && row.mcc !== '' && Number.isFinite(Number(row.mcc)) ? String(Number(row.mcc)) : '';
  const mccEntry = code && MCC[code] && !ctx.disabled.has(MCC[code]) && !['transfer', 'transfer_out', 'card_settlement', 'piggy'].includes(type) ? ENTRY_BY_ID.get(MCC[code]) : null;
  const fromEntry = (e, label, confidence) => {
    const ov = ctx.overridden.get(e.id);
    const cat = ov?.categoryId ? ctx.cats.find((c) => c.id === ov.categoryId) : matchCategory(ctx.cats, e.prefs);
    const t = e.type === 'subscription' ? (['card', 'bill', 'expense'].includes(type) ? 'subscription' : type) : typeFits(e.type, row.amount) && !['transfer_out', 'card_settlement'].includes(type) ? e.type : type;
    // Si no tienes esa categoría, se propone (y al guardar se crea) con el nombre concreto: Supermercado, Farmacia, Cafeterías…
    return done({ type: t, categoryId: cat ? cat.id : null, suggestedCategory: cat ? '' : e.category, subcategory: ov?.subcategory || e.subcategory, entry: e.id, rule: `${label} → ${cat ? cat.name : e.category}`, source: 'dictionary', confidence });
  };
  const loose = !!best && best.w.replace(/ /g, '').length <= 3;
  if (best && !(loose && mccEntry)) return fromEntry(best.e, `Diccionario: ${best.w.toLowerCase()}`, loose ? CONFIDENCE.dictionaryLoose : CONFIDENCE.dictionary);
  if (mccEntry) return fromEntry(mccEntry, `Tipo de comercio según el banco (MCC ${code})`, MCC_GENERIC.has(code) ? CONFIDENCE.mccGeneric : CONFIDENCE.mcc);

  // 6) Solo el tipo (transferencias, efectivo, pago de tarjeta…): no necesitan categoría
  if (['transfer', 'card_settlement', 'cash_withdrawal'].includes(type)) return done({ rule: TYPES[type].label, source: 'type', confidence: CONFIDENCE.typeOnly, reason: type === 'transfer' ? 'Parece un traspaso entre tus cuentas: confírmalo' : TYPES[type].label });
  if (type === 'transfer_out') return done({ rule: TYPES[type].label, source: 'type', confidence: CONFIDENCE.typeOnly, reason: counterparty ? `Transferencia a ${counterparty}: elige la categoría` : 'Transferencia: elige la categoría' });
  return done({ rule: 'Sin reconocer', source: 'none', confidence: CONFIDENCE.unknown, reason: 'No reconocido: elige la categoría' });
}

// ---------- IA opcional para descripciones desconocidas ----------
// Solo se usa con ANTHROPIC_API_KEY y si el usuario lo activa. Se envía ÚNICAMENTE la descripción limpia
// (sin números, IBAN ni importes) y la lista de categorías. El resultado siempre queda para revisar.
const cleanForAi = (s) => up(s).replace(/ES\d{2}[\dX\s]{10,}/g, '').replace(/\d+/g, ' ').replace(/[^A-Z&. ]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
let aiClient = null;
async function aiClassify(descriptions, cats) {
  if (!process.env.ANTHROPIC_API_KEY || !descriptions.length || !cats.length) return [];
  const list = [...new Set(descriptions.map(cleanForAi).filter((d) => d.length >= 3))].slice(0, 60);
  if (!list.length) return [];
  try {
    const AnthropicModule = require('@anthropic-ai/sdk');
    const Anthropic = AnthropicModule.default || AnthropicModule;
    aiClient ||= new Anthropic();
    const names = cats.map((c) => c.name);
    const schema = {
      type: 'object',
      properties: { items: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, category: { type: 'string', enum: [...names, 'DESCONOCIDO'] } }, required: ['text', 'category'], additionalProperties: false } } },
      required: ['items'], additionalProperties: false,
    };
    const r = await aiClient.beta.messages.create({
      model: process.env.CLASSIFY_MODEL || process.env.ASSISTANT_MODEL || 'claude-opus-5-5',
      max_tokens: 4000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low', format: { type: 'json_schema', schema } },
      system: 'Clasificas descripciones de movimientos bancarios españoles en una de las categorías dadas. Si no hay pistas claras en el texto, responde DESCONOCIDO. No inventes comercios.',
      messages: [{ role: 'user', content: `Categorías: ${names.join(', ')}\n\nDescripciones:\n${list.map((d) => `- ${d}`).join('\n')}` }],
    });
    const data = JSON.parse(r.content.find((b) => b.type === 'text')?.text || '{"items":[]}');
    return data.items.filter((i) => i.category !== 'DESCONOCIDO').map((i) => ({ text: i.text, categoryId: cats.find((c) => c.name === i.category)?.id })).filter((i) => i.categoryId);
  } catch (e) {
    console.error('[clasificación] IA no disponible:', e.message);
    return [];
  }
}

module.exports = { CATEGORY_STYLE, MCC, classify, buildContext, merchantOf, keyOf, typeOf, counterpartyOf, paymentMethodOf, TYPES, DICTIONARY, CONFIDENCE, HIGH, MEDIUM, reviewState, aiClassify, cleanForAi, matchWords, U };
