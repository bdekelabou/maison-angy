const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data', 'db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

let memoryDb = null;
let firebaseLoaded = false;
const FIREBASE_URL = 'https://maison-angy-default-rtdb.firebaseio.com/db.json';

function normalizeDbObject(data) {
  const dbObj = {
    settings: data.settings || { storeName: 'Maison Angy', currency: 'FCFA', currentCash: 81500 },
    products: data.products || [],
    orders: data.orders || [],
    deliveryPersons: data.deliveryPersons || [],
    deliveryZones: data.deliveryZones || [],
    trips: data.trips || [],
    cashTransactions: data.cashTransactions || [],
    users: data.users || [],
    shipments: data.shipments || [],
    suppliers: data.suppliers || [],
    stockLosses: data.stockLosses || []
  };
  ['products', 'orders', 'deliveryPersons', 'deliveryZones', 'trips', 'cashTransactions', 'users', 'shipments', 'suppliers', 'stockLosses'].forEach(k => {
    if (!Array.isArray(dbObj[k])) {
      if (typeof dbObj[k] === 'object' && dbObj[k] !== null) {
        dbObj[k] = Object.values(dbObj[k]).filter(Boolean);
      } else {
        dbObj[k] = [];
      }
    }
  });
  return dbObj;
}

// Helper to read DB
async function readDb() {
  if (!memoryDb || !firebaseLoaded) {
    try {
      console.log('Fetching DB from Firebase...');
      const res = await fetch(FIREBASE_URL);
      if (res.ok) {
        const data = await res.json();
        if (data && Object.keys(data).length > 0) {
          memoryDb = normalizeDbObject(data);
          firebaseLoaded = true;
          console.log('Firebase DB loaded successfully.');
        }
      } else {
        console.warn('Firebase response not ok:', res.status);
      }
    } catch (err) {
      console.error('Error reading db from Firebase:', err);
    }

    // Fallback to local data/db.json if Firebase failed
    if (!memoryDb && fs.existsSync(DATA_FILE)) {
      try {
        console.log('Loading fallback DB from local data/db.json...');
        const raw = fs.readFileSync(DATA_FILE, 'utf-8').replace(/^\uFEFF/, '');
        const localData = JSON.parse(raw);
        if (localData && Object.keys(localData).length > 0) {
          memoryDb = normalizeDbObject(localData);
        }
      } catch (localErr) {
        console.error('Error reading local db.json:', localErr);
      }
    }
    
    // Fallback if empty or failed
    if (!memoryDb || !memoryDb.settings) {
      console.log('Using default empty DB structure.');
      memoryDb = {
        settings: {
          storeName: 'Maison Angy',
          slogan: 'Mode & Élégance au Féminin',
          currency: 'FCFA',
          whatsappCountryCode: '228',
          whatsappNumber: '93849200',
          fullWhatsapp: '22893849200',
          initialCash: 81500,
          currentCash: 81500
        },
        products: [],
        orders: [],
        deliveryPersons: [],
        deliveryZones: [],
        trips: [],
        cashTransactions: [],
        users: [],
        shipments: [],
        suppliers: []
      };
    }
  }
  return memoryDb;
}

// Helper to write DB
async function saveDb(db) {
  memoryDb = db;
  try {
    // Also save locally for backup
    fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2), 'utf-8');
    
    // Push to Firebase only if Firebase was loaded or has non-empty products
    if (firebaseLoaded || (db.products && db.products.length > 0)) {
      const res = await fetch(FIREBASE_URL, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(db)
      });
      if (res.ok) firebaseLoaded = true;
    }
    return true;
  } catch (err) {
    console.error('Error writing db to Firebase:', err);
    return false;
  }
}

// Recalculate cash balance from transactions
function recalculateCash(db) {
  let running = 0;
  // Sort chronologically
  db.cashTransactions.sort((a, b) => (a.dateTime || '').localeCompare(b.dateTime || ''));
  
  db.cashTransactions.forEach(t => {
    running += (t.encaissement || 0) + (t.depot || 0) - (t.retrait || 0) + (t.ecart || 0);
  });
  db.settings.currentCash = running;
  return running;
}

// Compute key performance statistics
function computeStats(db) {
  const validOrders = (db.orders || []).filter(o => o.status !== 'ANNULE');
  const paidOrDeliveredOrders = validOrders.filter(o => o.status === 'LIVRE' || o.paymentStatus === 'PAYE' || (o.amountPaid && o.amountPaid > 0));

  const totalSales = validOrders
    .reduce((sum, o) => sum + (o.amountPaid !== undefined ? o.amountPaid : (o.paymentStatus === 'PAYE' || o.status === 'LIVRE' ? o.totalOrder : 0)), 0);

  // Gain brut sur les ventes (Prix de vente - Coût d'achat des articles vendus)
  const totalGrossMargin = paidOrDeliveredOrders
    .reduce((sum, o) => sum + (o.marginNet !== undefined ? o.marginNet : (o.marginGross || 0)), 0);

  // Frais de déplacement pour les marchandises
  const trips = db.trips || [];
  const totalTripsCost = trips
    .filter(t => !t.category || t.category === 'DEPLACEMENT')
    .reduce((sum, t) => sum + (parseFloat(t.cost) || 0), 0);

  // Salaires et autres charges enregistrés dans Déplacements/Charges ou Caisse
  const tripsSalaries = trips
    .filter(t => t.category === 'SALAIRE')
    .reduce((sum, t) => sum + (parseFloat(t.cost) || 0), 0);

  const tripsCharges = trips
    .filter(t => t.category === 'CHARGE')
    .reduce((sum, t) => sum + (parseFloat(t.cost) || 0), 0);

  function isCashSalaryTx(c) {
    if (!c || !(parseFloat(c.retrait) > 0)) return false;
    if (c.fromTrip || c.tripId || c.fromShipment || c.shipmentId) return false;
    if (c.category === 'FOURNISSEUR' || c.category === 'DEPLACEMENT' || c.category === 'CHARGE') return false;
    if (c.category === 'SALAIRE') return true;
    const txt = String(c.commentaires || '');
    if (/arrivage|fournisseur|marchandise/i.test(txt)) return false;
    return /\b(salaire|salaires|paie|rémunération|remuneration)\b/i.test(txt);
  }

  function isCashChargeTx(c) {
    if (!c || !(parseFloat(c.retrait) > 0)) return false;
    if (c.fromTrip || c.tripId || c.fromShipment || c.shipmentId) return false;
    return c.category === 'CHARGE';
  }

  const cashSalaries = (db.cashTransactions || [])
    .filter(isCashSalaryTx)
    .reduce((sum, c) => sum + (parseFloat(c.retrait) || 0), 0);

  const cashCharges = (db.cashTransactions || [])
    .filter(isCashChargeTx)
    .reduce((sum, c) => sum + (parseFloat(c.retrait) || 0), 0);

  const totalSalariesCost = tripsSalaries + cashSalaries;
  const totalOtherCharges = tripsCharges + cashCharges;

  // Pertes (articles cassés/abîmés) et Cadeaux/Échantillons Live
  const stockLosses = db.stockLosses || [];
  const totalLossesCost = stockLosses
    .filter(l => l.type === 'PERTE' || l.type === 'AVARIE')
    .reduce((sum, l) => sum + (parseFloat(l.totalCost) || 0), 0);

  const totalGiftsCost = stockLosses
    .filter(l => l.type === 'OFFERT' || l.type === 'CADEAU' || l.type === 'ECHANTILLON')
    .reduce((sum, l) => sum + (parseFloat(l.totalCost) || 0), 0);

  // Bénéfice Net Réel = Gain Brut - Déplacements Marchandises - Salaires - Charges - Pertes - Cadeaux Live
  const totalNetMargin = totalGrossMargin - totalTripsCost - totalSalariesCost - totalOtherCharges - totalLossesCost - totalGiftsCost;

  const totalDebts = validOrders
    .reduce((sum, o) => sum + (o.remainingAmount !== undefined ? o.remainingAmount : 0), 0);

  const debtOrdersCount = validOrders.filter(o => (o.remainingAmount > 0)).length;

  const pendingOrders = validOrders.filter(o => o.status !== 'LIVRE').length;
  const lowStockCount = (db.products || []).filter(p => p.stock <= (p.minStockAlert || 3)).length;
  const totalStockValue = (db.products || []).reduce((sum, p) => sum + (p.stock * (p.costPrice || 0)), 0);
  const totalPotentialSale = (db.products || []).reduce((sum, p) => sum + (p.stock * (p.isPromo ? p.promoPrice : p.salePrice)), 0);

  return {
    totalSales,
    totalGrossMargin,
    totalTripsCost,
    totalSalariesCost,
    totalOtherCharges,
    totalLossesCost,
    totalGiftsCost,
    totalNetMargin,
    totalDebts,
    debtOrdersCount,
    pendingOrders,
    lowStockCount,
    totalStockValue,
    totalPotentialSale,
    currentCash: db.settings.currentCash || 81500,
    productCount: (db.products || []).length,
    orderCount: (db.orders || []).length
  };
}

// Helper to parse JSON body
function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

// MIME types
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

const UPLOADS_DIR = path.join(PUBLIC_DIR, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

const server = http.createServer(async (req, res) => {
  try {
  const parsedUrl = url.parse(req.url, true);
  let pathname = parsedUrl.pathname;

  // CORS headers for convenience
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // --- API ROUTES ---
  if (pathname.startsWith('/api/')) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');

    // POST /api/upload (Direct Image Upload to ImgBB)
    if (pathname === '/api/upload' && req.method === 'POST') {
      try {
        const data = await parseBody(req);
        const imageStr = data.image || data.dataUrl || data.file;
        if (!imageStr) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'Aucune image reçue.' }));
          return;
        }

        let base64Data = imageStr;
        if (imageStr.includes(';base64,')) {
          base64Data = imageStr.split(';base64,')[1];
        }

        // Upload to ImgBB
        const IMGBB_KEY = 'c842f1590d50012043c629d2268de3b3';
        const formData = new URLSearchParams();
        formData.append('key', IMGBB_KEY);
        formData.append('image', base64Data);

        const imgbbRes = await fetch('https://api.imgbb.com/1/upload', {
          method: 'POST',
          body: formData
        });
        
        const imgbbData = await imgbbRes.json();
        
        if (imgbbRes.ok && imgbbData.success) {
          res.writeHead(200);
          res.end(JSON.stringify({
            success: true,
            url: imgbbData.data.url, // Directly gives a fast global CDN url
            filename: imgbbData.data.title || 'image'
          }));
        } else {
          throw new Error((imgbbData.error && imgbbData.error.message) || 'ImgBB upload failed');
        }
        return;
      } catch (err) {
        console.error('Erreur upload ImgBB:', err);
        res.writeHead(500);
        res.end(JSON.stringify({ error: 'Erreur upload: ' + err.message }));
        return;
      }
    }

    const db = await readDb();

    // POST /api/login (Multi-User Authentication: Admin or Gérante)
    if (pathname === '/api/login' && req.method === 'POST') {
      const data = await parseBody(req);
      const userPhone = (data.username || data.phone || '').toString().trim().replace(/[^0-9]/g, '');
      const userPass = (data.password || '').toString().trim();

      const users = db.users || [
        { id: 1, name: "Ange Ines", phone: "93849200", password: "password2026", role: "ADMIN", roleLabel: "Propriétaire & Administratrice" }
      ];

      // Match either by phone and password in users list, or fallback to admin settings
      const found = users.find(u => {
        const uClean = (u.phone || '').toString().trim().replace(/[^0-9]/g, '');
        return uClean === userPhone && u.password === userPass;
      });

      if (found) {
        res.writeHead(200);
        res.end(JSON.stringify({
          success: true,
          token: 'angy_token_' + found.id + '_' + Date.now(),
          user: {
            id: found.id,
            name: found.name,
            phone: found.phone,
            role: found.role,
            roleLabel: found.roleLabel || (found.role === 'ADMIN' ? 'Propriétaire' : 'Gérante'),
            permissions: found.permissions || (found.role === 'ADMIN' ? {
              products: true, orders: true, delivery: true, trips: true, cash: true, profits: true, settings: true, team: true
            } : {
              products: true, orders: true, delivery: true, trips: false, cash: false, profits: false, settings: false, team: false
            })
          }
        }));
      } else if (userPhone === (db.settings.adminUsername || '93849200').replace(/[^0-9]/g, '') && userPass === (db.settings.adminPassword || 'password2026')) {
        res.writeHead(200);
        res.end(JSON.stringify({
          success: true,
          token: 'angy_token_admin_' + Date.now(),
          user: {
            id: 1,
            name: "Ange Ines",
            phone: db.settings.adminUsername || "93849200",
            role: "ADMIN",
            roleLabel: "Propriétaire & Administratrice"
          }
        }));
      } else {
        res.writeHead(401);
        res.end(JSON.stringify({
          success: false,
          error: 'Numéro ou mot de passe incorrect.'
        }));
      }
      return;
    }

    // --- USERS MANAGEMENT (Admin creates / manages Gérantes) ---
    if (pathname === '/api/users' && req.method === 'GET') {
      res.writeHead(200);
      res.end(JSON.stringify(db.users || []));
      return;
    }

    if (pathname === '/api/users' && req.method === 'POST') {
      const data = await parseBody(req);
      if (!db.users) db.users = [];
      const newUser = {
        id: db.users.length > 0 ? Math.max(...db.users.map(u => u.id)) + 1 : 1,
        name: data.name || 'Nouvelle Gérante',
        phone: (data.phone || '').toString().trim().replace(/[^0-9]/g, ''),
        password: data.password || 'gerante2026',
        role: data.role || 'GERANTE',
        roleLabel: data.roleLabel || (data.role === 'ADMIN' ? 'Propriétaire' : 'Gérante Boutique'),
        permissions: data.permissions || (data.role === 'ADMIN' ? {
          products: true, orders: true, delivery: true, trips: true, cash: true, profits: true, settings: true, team: true
        } : {
          products: true, orders: true, delivery: true, trips: false, cash: false, profits: false, settings: false, team: false
        }),
        createdAt: new Date().toISOString().split('T')[0]
      };
      db.users.push(newUser);
      await saveDb(db);
      res.writeHead(201);
      res.end(JSON.stringify({ success: true, user: newUser }));
      return;
    }

    if (pathname.startsWith('/api/users/') && req.method === 'PUT') {
      const id = parseInt(pathname.split('/')[3]);
      const data = await parseBody(req);
      if (!db.users) db.users = [];
      const idx = db.users.findIndex(u => u.id === id);
      if (idx !== -1) {
        // Prevent changing master admin role to non-admin
        if (db.users[idx].role === 'ADMIN' && data.role && data.role !== 'ADMIN') {
          delete data.role;
        }
        db.users[idx] = { ...db.users[idx], ...data, id };
        await saveDb(db);
        res.writeHead(200);
        res.end(JSON.stringify({ success: true, user: db.users[idx] }));
      } else {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'User not found' }));
      }
      return;
    }

    if (pathname.startsWith('/api/users/') && req.method === 'DELETE') {
      const id = parseInt(pathname.split('/')[3]);
      if (!db.users) db.users = [];
      const userToDelete = db.users.find(u => u.id === id);
      if (userToDelete && userToDelete.role === 'ADMIN') {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Impossible de supprimer le compte Propriétaire principal.' }));
        return;
      }
      db.users = db.users.filter(u => u.id !== id);
      await saveDb(db);
      res.writeHead(200);
      res.end(JSON.stringify({ success: true }));
      return;
    }

    // GET /api/all or /api/data
    if ((pathname === '/api/all' || pathname === '/api/data') && req.method === 'GET') {
      recalculateCash(db);
      res.writeHead(200);
      res.end(JSON.stringify({
        settings: db.settings,
        products: db.products,
        orders: db.orders,
        deliveryPersons: db.deliveryPersons,
        trips: db.trips,
        cashTransactions: db.cashTransactions.slice(-50), // last 50
        cashCount: db.cashTransactions.length,
        users: db.users || [],
        shipments: db.shipments || [],
        suppliers: db.suppliers || ['Grossiste Assigamé (Lomé)', 'Fournisseur Cotonou / Nigéria', 'Importateur Chine / Dubaï', 'Autre Fournisseur'],
        stockLosses: db.stockLosses || [],
        deliveryZones: db.deliveryZones || [],
        stats: computeStats(db)
      }));
      return;
    }

    // GET /api/stats
    if (pathname === '/api/stats' && req.method === 'GET') {
      res.writeHead(200);
      res.end(JSON.stringify(computeStats(db)));
      return;
    }

    // --- SHIPMENTS & RECEPTIONS (HIBOUTIK STYLE) ---
    if (pathname === '/api/shipments' && req.method === 'GET') {
      res.writeHead(200);
      res.end(JSON.stringify(db.shipments || []));
      return;
    }

    if (pathname === '/api/shipments' && req.method === 'POST') {
      const data = await parseBody(req);
      if (!db.shipments) db.shipments = [];
      if (!db.products) db.products = [];

      const count = db.shipments.length + 1;
      const shipmentNumber = data.number || ('ARR-' + new Date().getFullYear() + '-' + String(count).padStart(3, '0'));
      const items = Array.isArray(data.items) ? data.items : [];

      let totalQty = 0;
      let totalCost = 0;

      const processedItems = items.map(it => {
        const prodId = parseInt(it.productId);
        const p = db.products.find(prod => prod.id === prodId);
        const qty = parseInt(it.quantity) || 0;
        const cost = parseFloat(it.costPrice) || (p ? p.costPrice : 0);
        const sale = parseFloat(it.salePrice) || (p ? p.salePrice : 0);

        if (p && qty > 0) {
          p.stock = (p.stock || 0) + qty;
          p.costPrice = cost; // met à jour le coût d'achat au dernier arrivage
          if (it.salePrice && parseFloat(it.salePrice) > 0) {
            p.salePrice = parseFloat(it.salePrice); // met à jour le prix de vente habituel si spécifié
          }
          if (p.isArchived) {
            p.isArchived = false; // Réactiver l'article s'il était archivé
          }
        }

        const lineTotal = qty * cost;
        totalQty += qty;
        totalCost += lineTotal;

        return {
          productId: prodId,
          productName: p ? p.name : (it.productName || 'Article'),
          quantity: qty,
          costPrice: cost,
          salePrice: sale,
          totalCost: lineTotal
        };
      });

      const newShipment = {
        id: db.shipments.length > 0 ? Math.max(...db.shipments.map(s => s.id)) + 1 : 1,
        number: shipmentNumber,
        supplier: data.supplier || 'Fournisseur Général',
        date: data.date || new Date().toISOString().split('T')[0],
        items: processedItems,
        totalQuantity: totalQty,
        totalCost: totalCost,
        notes: data.notes || '',
        registeredBy: data.registeredBy || 'Ange Ines',
        createdAt: new Date().toISOString()
      };

      // Par défaut on paie avec la caisse sauf si explicitement false
      const payFromCash = (data.payFromCash !== false && data.payFromCash !== 'false');
      newShipment.paidFromCash = payFromCash;

      // Si payFromCash est activé
      if (payFromCash && totalCost > 0) {
        if (!db.cashTransactions) db.cashTransactions = [];
        const nowStr = new Date().toISOString().replace('T', ' ').substring(0, 19);
        db.cashTransactions.push({
          id: db.cashTransactions.length > 0 ? Math.max(...db.cashTransactions.map(t => t.id || 0)) + 1 : 1,
          dateTime: nowStr,
          user: data.registeredBy || 'Ange Ines',
          retrait: totalCost,
          depot: 0,
          encaissement: 0,
          creditClient: '',
          ecart: 0,
          total: 0,
          category: 'FOURNISSEUR',
          fromShipment: true,
          shipmentId: newShipment.id,
          commentaires: `Achat Stock Arrivage ${shipmentNumber} - ${newShipment.supplier}`
        });
        recalculateCash(db);
      }

      db.shipments.unshift(newShipment);
      await saveDb(db);

      res.writeHead(201);
      res.end(JSON.stringify({
        success: true,
        shipment: newShipment,
        products: db.products,
        currentCash: db.settings.currentCash
      }));
      return;
    }

    // --- SHIPMENT MODIFICATION & DELETION ---
    if (pathname.startsWith('/api/shipments/') && req.method === 'DELETE') {
      const id = parseInt(pathname.split('/').pop());
      const idx = db.shipments.findIndex(s => s.id === id);
      if (idx !== -1) {
        const ship = db.shipments[idx];
        // Revert stock
        (ship.items || []).forEach(it => {
          const p = db.products.find(prod => prod.id === parseInt(it.productId));
          if (p) p.stock = Math.max(0, (p.stock || 0) - parseInt(it.quantity));
        });
        // Si cet arrivage avait été payé avec la caisse, rembourser la caisse
        if (db.cashTransactions) {
          const initLen = db.cashTransactions.length;
          db.cashTransactions = db.cashTransactions.filter(t => !(t.fromShipment && t.shipmentId === id));
          if (db.cashTransactions.length !== initLen) {
            recalculateCash(db);
          }
        }
        db.shipments.splice(idx, 1);
        await saveDb(db);
        res.writeHead(200);
        res.end(JSON.stringify({ success: true, currentCash: db.settings.currentCash }));
      } else {
        res.writeHead(404);
        res.end(JSON.stringify({ success: false, error: 'Not found' }));
      }
      return;
    }

    if (pathname.startsWith('/api/shipments/') && req.method === 'PUT') {
      const id = parseInt(pathname.split('/').pop());
      const idx = db.shipments.findIndex(s => s.id === id);
      if (idx !== -1) {
        const oldShip = db.shipments[idx];
        const data = await parseBody(req);
        
        // 1. Revert old stock
        (oldShip.items || []).forEach(it => {
          const p = db.products.find(prod => prod.id === parseInt(it.productId));
          if (p) p.stock = Math.max(0, (p.stock || 0) - parseInt(it.quantity));
        });

        // 2. Apply new stock and prices
        const items = Array.isArray(data.items) ? data.items : [];
        let totalQty = 0;
        let totalCost = 0;

        const processedItems = items.map(it => {
          const prodId = parseInt(it.productId);
          const p = db.products.find(prod => prod.id === prodId);
          const qty = parseInt(it.quantity) || 0;
          const cost = parseFloat(it.costPrice) || (p ? p.costPrice : 0);
          const sale = parseFloat(it.salePrice) || (p ? p.salePrice : 0);

          if (p && qty > 0) {
            p.stock = (p.stock || 0) + qty;
            p.costPrice = cost;
            if (it.salePrice && parseFloat(it.salePrice) > 0) p.salePrice = parseFloat(it.salePrice);
          }
          const lineTotal = qty * cost;
          totalQty += qty;
          totalCost += lineTotal;

          return {
            productId: prodId,
            productName: p ? p.name : (it.productName || 'Article'),
            quantity: qty,
            costPrice: cost,
            salePrice: sale,
            totalCost: lineTotal
          };
        });

        db.shipments[idx] = {
          ...oldShip,
          number: data.number || oldShip.number,
          supplier: data.supplier || oldShip.supplier,
          date: data.date || oldShip.date,
          notes: data.notes !== undefined ? data.notes : oldShip.notes,
          items: processedItems,
          totalQuantity: totalQty,
          totalCost: totalCost
        };
        await saveDb(db);
        res.writeHead(200);
        res.end(JSON.stringify({ success: true, shipment: db.shipments[idx] }));
      } else {
        res.writeHead(404);
        res.end(JSON.stringify({ success: false, error: 'Not found' }));
      }
      return;
    }


    // --- STOCK LOSSES & GIFTS (PERTES & CADEAUX LIVES) ---
    if (pathname === '/api/losses' && req.method === 'GET') {
      res.writeHead(200);
      res.end(JSON.stringify(db.stockLosses || []));
      return;
    }

    if (pathname === '/api/losses' && req.method === 'POST') {
      const data = await parseBody(req);
      if (!db.stockLosses) db.stockLosses = [];
      const pId = parseInt(data.productId);
      const p = db.products.find(prod => prod.id === pId);
      const qty = parseInt(data.quantity) || 1;
      const cost = p ? (p.costPrice || 0) : (parseFloat(data.costPrice) || 0);
      const totalCost = qty * cost;

      if (p) {
        p.stock = Math.max(0, (p.stock || 0) - qty);
      }

      const newLoss = {
        id: db.stockLosses.length > 0 ? Math.max(...db.stockLosses.map(l => l.id || 0)) + 1 : 1,
        date: data.date || new Date().toISOString().split('T')[0],
        type: data.type === 'OFFERT' ? 'OFFERT' : 'PERTE',
        category: data.category || (data.type === 'OFFERT' ? 'CADEAU_LIVE' : 'CASSE'),
        productId: pId,
        productName: p ? p.name : (data.productName || 'Article'),
        quantity: qty,
        costPrice: cost,
        totalCost: totalCost,
        reason: data.reason || (data.type === 'OFFERT' ? 'Offert sur Live TikTok / Cadeau' : 'Article cassé ou abîmé'),
        registeredBy: data.registeredBy || 'Ange Ines',
        createdAt: new Date().toISOString()
      };

      db.stockLosses.unshift(newLoss);
      await saveDb(db);

      res.writeHead(201);
      res.end(JSON.stringify({
        success: true,
        loss: newLoss,
        products: db.products,
        stats: computeStats(db)
      }));
      return;
    }

    if (pathname.startsWith('/api/losses/') && req.method === 'DELETE') {
      const id = parseInt(pathname.split('/').pop());
      if (!db.stockLosses) db.stockLosses = [];
      const idx = db.stockLosses.findIndex(l => l.id === id);
      if (idx !== -1) {
        const loss = db.stockLosses[idx];
        const p = db.products.find(prod => prod.id === loss.productId);
        if (p) {
          p.stock = (p.stock || 0) + (loss.quantity || 1);
        }
        db.stockLosses.splice(idx, 1);
        await saveDb(db);
        res.writeHead(200);
        res.end(JSON.stringify({ success: true, products: db.products, stats: computeStats(db) }));
      } else {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'Loss record not found' }));
      }
      return;
    }

    // --- CASH DELETION ---
    if (pathname.startsWith('/api/cash/') && req.method === 'DELETE') {
      const id = parseInt(pathname.split('/').pop());
      db.cashTransactions.sort((a, b) => (a.dateTime || '').localeCompare(b.dateTime || ''));
      
      const idx = db.cashTransactions.findIndex(t => t.id === id);
      if (idx === -1) {
        res.writeHead(404);
        res.end(JSON.stringify({ success: false, error: 'Non trouvé' }));
        return;
      }
      
      if (idx !== db.cashTransactions.length - 1) {
        res.writeHead(403);
        res.end(JSON.stringify({ success: false, error: 'Seule la transaction la plus récente peut être supprimée.' }));
        return;
      }

      // It is the last one, safe to delete
      db.cashTransactions.pop();
      recalculateCash(db);
      await saveDb(db);
      res.writeHead(200);
      res.end(JSON.stringify({ success: true, currentCash: db.settings.currentCash }));
      return;
    }

    // --- PRODUCTS ---
    if (pathname === '/api/products' && req.method === 'GET') {
      res.writeHead(200);
      res.end(JSON.stringify(db.products));
      return;
    }

    if (pathname === '/api/products' && req.method === 'POST') {
      const data = await parseBody(req);
      const rawImages = Array.isArray(data.images) ? data.images.map(img => (img || '').trim()).filter(Boolean) : [];
      if (rawImages.length === 0 && data.image) {
        rawImages.push(data.image.trim());
      }
      if (rawImages.length === 0) {
        rawImages.push('https://images.unsplash.com/photo-1582533561751-ef6f6ab93a2e?w=500&auto=format&fit=crop&q=80');
      }
      let coverIndex = parseInt(data.coverIndex);
      if (isNaN(coverIndex) || coverIndex < 0 || coverIndex >= rawImages.length) {
        coverIndex = 0;
      }
      const coverImage = rawImages[coverIndex] || rawImages[0];

      const newProduct = {
        id: db.products.length > 0 ? Math.max(...db.products.map(p => p.id)) + 1 : 1,
        name: data.name || 'Nouvel Article',
        category: data.category || 'Général',
        costPrice: parseFloat(data.costPrice) || 0,
        salePrice: parseFloat(data.salePrice) || 0,
        promoPrice: parseFloat(data.promoPrice) || 0,
        isPromo: Boolean(data.isPromo),
        isFeatured: Boolean(data.isFeatured),
        published: data.published !== false,
        stock: parseInt(data.stock) || 0,
        minStockAlert: parseInt(data.minStockAlert) || 3,
        description: data.description || '',
        image: coverImage,
        images: rawImages,
        coverIndex: coverIndex,
        available: data.available !== false
      };
      db.products.push(newProduct);
      await saveDb(db);
      res.writeHead(201);
      res.end(JSON.stringify({ success: true, product: newProduct }));
      return;
    }

    if (pathname.startsWith('/api/products/') && req.method === 'PUT') {
      const id = parseInt(pathname.split('/')[3]);
      const data = await parseBody(req);
      const idx = db.products.findIndex(p => p.id === id);
      if (idx !== -1) {
        let updated = { ...db.products[idx], ...data, id };
        if (Array.isArray(data.images)) {
          const cleanImages = data.images.map(i => (i || '').trim()).filter(Boolean);
          if (cleanImages.length > 0) {
            updated.images = cleanImages;
            let coverIndex = parseInt(data.coverIndex);
            if (isNaN(coverIndex) || coverIndex < 0 || coverIndex >= cleanImages.length) {
              coverIndex = 0;
            }
            updated.coverIndex = coverIndex;
            updated.image = cleanImages[coverIndex];
          }
        } else if (data.image) {
          updated.image = data.image.trim();
          if (!updated.images || updated.images.length === 0) {
            updated.images = [updated.image];
            updated.coverIndex = 0;
          }
        }
        db.products[idx] = updated;
        await saveDb(db);
        res.writeHead(200);
        res.end(JSON.stringify({ success: true, product: db.products[idx] }));
      } else {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'Product not found' }));
      }
      return;
    }

    if (pathname.startsWith('/api/products/') && req.method === 'DELETE') {
      const id = parseInt(pathname.split('/')[3]);
      db.products = db.products.filter(p => p.id !== id);
      await saveDb(db);
      res.writeHead(200);
      res.end(JSON.stringify({ success: true }));
      return;
    }

    // --- ORDERS ---
    if (pathname === '/api/orders' && req.method === 'GET') {
      res.writeHead(200);
      res.end(JSON.stringify(db.orders));
      return;
    }

    // CREATE ORDER (From Client Store or Direct POS / Admin)
    if (pathname === '/api/orders' && req.method === 'POST') {
      const data = await parseBody(req);
      const maxNum = (db.orders || []).reduce((max, o) => {
        const m = String(o.id || '').match(/CMD-\d{4}-(\d+)/);
        if (m) {
          const num = parseInt(m[1], 10);
          return num > max ? num : max;
        }
        return max;
      }, 0);
      const orderId = 'CMD-' + new Date().getFullYear() + '-' + String(maxNum + 1).padStart(3, '0');
      
      const items = (data.items || []).map(item => {
        const prod = db.products.find(p => p.id === parseInt(item.productId));
        const unitCost = prod ? (prod.costPrice || 0) : 0;
        const unitPrice = (item.unitPrice !== undefined && item.unitPrice !== null && item.unitPrice !== '') ? parseFloat(item.unitPrice) : (prod ? (prod.isPromo ? prod.promoPrice : prod.salePrice) : 0);
        const qty = parseInt(item.quantity, 10);
        return {
          productId: parseInt(item.productId),
          productName: item.productName || (prod ? prod.name : 'Article'),
          selectedSize: item.selectedSize || '',
          selectedColor: item.selectedColor || '',
          quantity: isNaN(qty) ? 0 : qty,
          unitPrice: unitPrice,
          costPrice: unitCost,
          total: unitPrice * (isNaN(qty) ? 0 : qty)
        };
      });

      // Validate quantities and cumulative stock across all rows (prevents duplicate-line over-selling)
      if (items.length === 0) {
        res.writeHead(400);
        res.end(JSON.stringify({ success: false, error: 'Veuillez ajouter au moins un article à la vente.' }));
        return;
      }
      const invalidQtyItem = items.find(it => !it.quantity || it.quantity < 1);
      if (invalidQtyItem) {
        res.writeHead(400);
        res.end(JSON.stringify({
          success: false,
          error: `Quantité invalide pour "${(invalidQtyItem.productName || 'Article').trim()}" (minimum 1 pièce).`
        }));
        return;
      }

      const requestedByProduct = {};
      items.forEach(it => {
        if (!Number.isNaN(it.productId)) {
          requestedByProduct[it.productId] = (requestedByProduct[it.productId] || 0) + it.quantity;
        }
      });

      const stockErrors = [];
      Object.keys(requestedByProduct).forEach(pidStr => {
        const pid = parseInt(pidStr, 10);
        const reqQty = requestedByProduct[pid];
        const prod = db.products.find(p => p.id === pid);
        if (prod) {
          const avail = prod.stock || 0;
          if (reqQty > avail) {
            stockErrors.push(`"${(prod.name || 'Article').trim()}" : ${reqQty} pcs demandées alors que seulement ${avail} pcs sont en stock`);
          }
        }
      });

      if (stockErrors.length > 0) {
        res.writeHead(400);
        res.end(JSON.stringify({
          success: false,
          error: 'Stock insuffisant (seuil dépassé) — ' + stockErrors.join(' ; ')
        }));
        return;
      }

      const totalItems = items.reduce((sum, it) => sum + it.total, 0);
      const deliveryFee = parseFloat(data.deliveryFee) || 0;
      const totalOrder = totalItems + (data.deliveryFeePayer === 'CLIENT' ? deliveryFee : 0);
      const totalCost = items.reduce((sum, it) => sum + (it.costPrice * it.quantity), 0);
      const marginGross = totalItems - totalCost;
      const marginNet = marginGross - (data.deliveryFeePayer === 'BOUTIQUE' ? deliveryFee : 0);

      // Payment & Debt Handling (Zoho style)
      let amountPaid = 0;
      if (data.amountPaid !== undefined && data.amountPaid !== null && data.amountPaid !== '') {
        amountPaid = parseFloat(data.amountPaid) || 0;
      } else if (data.paymentStatus === 'PAYE') {
        amountPaid = totalOrder;
      }

      const remainingAmount = Math.max(0, totalOrder - amountPaid);
      let paymentStatus = data.paymentStatus;
      if (!paymentStatus) {
        if (remainingAmount === 0 && amountPaid > 0) paymentStatus = 'PAYE';
        else if (amountPaid > 0 && remainingAmount > 0) paymentStatus = 'PARTIEL';
        else if (amountPaid === 0 && remainingAmount > 0) paymentStatus = 'IMPAYE';
        else paymentStatus = 'PAYE';
      }

      const nowStr = new Date().toISOString().replace('T', ' ').substring(0, 19);

      const payments = [];
      if (amountPaid > 0) {
        payments.push({
          amount: amountPaid,
          method: data.paymentMethod || 'ESPECES',
          date: nowStr,
          note: data.paymentNote || (remainingAmount > 0 ? 'Acompte initial' : 'Règlement intégral')
        });
      }

      const isDirectSale = data.orderSource === 'DIRECTE' || data.deliveryMode === 'VENTE_DIRECTE';

      const newOrder = {
        id: orderId,
        orderSource: isDirectSale ? 'DIRECTE' : (data.orderSource || 'SITE_WEB'),
        customerName: data.customerName || 'Cliente Maison Angy',
        customerPhone: data.customerPhone || '',
        customerAddress: data.customerAddress || (isDirectSale ? 'Vente sur place / Maison' : ''),
        deliveryMode: data.deliveryMode || (isDirectSale ? 'VENTE_DIRECTE' : 'LIVRAISON_DOMICILE'),
        deliveryFee: deliveryFee,
        deliveryFeePayer: data.deliveryFeePayer || 'CLIENT',
        deliveryPersonId: data.deliveryPersonId || null,
        deliveryPersonName: data.deliveryPersonName || '',
        deliveryPersonPhone: data.deliveryPersonPhone || '',
        status: data.status || (isDirectSale ? 'LIVRE' : 'A_PREPARER'),
        paymentStatus: paymentStatus,
        paymentMethod: data.paymentMethod || 'ESPECES',
        amountPaid: amountPaid,
        remainingAmount: remainingAmount,
        payments: payments,
        items: items,
        totalItems,
        totalOrder,
        marginGross,
        marginNet,
        createdAt: nowStr,
        notes: data.notes || ''
      };

      // Deduct stock
      items.forEach(it => {
        const p = db.products.find(prod => prod.id === parseInt(it.productId));
        if (p) {
          p.stock = Math.max(0, (p.stock || 0) - it.quantity);
        }
      });

      // Record in cash register if payment received immediately
      if (amountPaid > 0) {
        db.cashTransactions.push({
          id: db.cashTransactions.length + 1,
          dateTime: nowStr,
          user: data.registeredBy || 'Ange Ines',
          retrait: 0,
          depot: 0,
          encaissement: amountPaid,
          creditClient: remainingAmount > 0 ? (newOrder.customerName + ' (Reste: ' + remainingAmount + ' F)') : '',
          ecart: 0,
          total: 0,
          commentaires: 'Vente ' + (isDirectSale ? 'Directe ' : '') + orderId + ' - ' + newOrder.customerName + 
            (remainingAmount > 0 ? ' (Acompte: ' + amountPaid + ' F / Reste dû: ' + remainingAmount + ' F)' : ' (Payé 100%)')
        });
        recalculateCash(db);
      }

      db.orders.unshift(newOrder); // newest first
      await saveDb(db);
      res.writeHead(201);
      res.end(JSON.stringify({ success: true, order: newOrder, currentCash: db.settings.currentCash }));
      return;
    }

    // RECORD A PAYMENT ON A DEBT / ORDER (Zoho style partial or full payment)
    if (pathname.match(/^\/api\/orders\/[^\/]+\/payments$/) && req.method === 'POST') {
      const orderId = pathname.split('/')[3];
      const data = await parseBody(req);
      const order = db.orders.find(o => o.id === orderId);
      if (!order) {
        res.writeHead(404);
        res.end(JSON.stringify({ success: false, error: 'Commande introuvable' }));
        return;
      }
      const payAmt = parseFloat(data.amount) || 0;
      if (payAmt <= 0) {
        res.writeHead(400);
        res.end(JSON.stringify({ success: false, error: 'Montant de paiement invalide' }));
        return;
      }

      const nowStr = new Date().toISOString().replace('T', ' ').substring(0, 19);
      if (!order.payments) order.payments = [];
      order.payments.push({
        amount: payAmt,
        method: data.method || 'ESPECES',
        date: nowStr,
        note: data.note || 'Règlement dette / Versement'
      });

      order.amountPaid = (order.amountPaid || 0) + payAmt;
      order.remainingAmount = Math.max(0, (order.totalOrder || 0) - order.amountPaid);
      if (order.remainingAmount === 0) {
        order.paymentStatus = 'PAYE';
      } else {
        order.paymentStatus = 'PARTIEL';
      }

      // Record into cash register!
      db.cashTransactions.push({
        id: db.cashTransactions.length + 1,
        dateTime: nowStr,
        user: data.registeredBy || 'Ange Ines',
        retrait: 0,
        depot: 0,
        encaissement: payAmt,
        creditClient: order.remainingAmount > 0 ? (order.customerName + ' (Reste: ' + order.remainingAmount + ' F)') : '',
        ecart: 0,
        total: 0,
        commentaires: 'Règlement dette ' + order.id + ' - ' + order.customerName + ' (Versement: ' + payAmt + ' F' + (order.remainingAmount > 0 ? ' / Reste: ' + order.remainingAmount + ' F' : ' / Soldé ✅') + ')'
      });
      recalculateCash(db);
      await saveDb(db);

      res.writeHead(200);
      res.end(JSON.stringify({ success: true, order, currentCash: db.settings.currentCash }));
      return;
    }

    // UPDATE ORDER (Assign delivery person, change status, validate payment)
    if (pathname.match(/^\/api\/orders\/[^\/]+$/) && req.method === 'PUT') {
      const orderId = pathname.split('/')[3];
      const data = await parseBody(req);
      const idx = db.orders.findIndex(o => o.id === orderId);
      if (idx !== -1) {
        const oldOrder = db.orders[idx];
        const updated = { ...oldOrder, ...data };

        // If items are being updated
        if (data.items && Array.isArray(data.items)) {
          if (data.items.length === 0) {
            res.writeHead(400);
            res.end(JSON.stringify({ success: false, error: 'Une commande doit contenir au moins un article.' }));
            return;
          }

          // Prepare new items
          const newItems = data.items.map(it => {
            const prod = db.products.find(p => p.id === parseInt(it.productId));
            const unitCost = prod ? (prod.costPrice || 0) : (it.costPrice || 0);
            const unitPrice = parseFloat(it.unitPrice) || 0;
            const qty = parseInt(it.quantity, 10);
            return {
              productId: parseInt(it.productId),
              productName: it.productName || (prod ? prod.name : 'Article'),
              selectedSize: it.selectedSize || '',
              selectedColor: it.selectedColor || '',
              quantity: isNaN(qty) ? 0 : qty,
              unitPrice: unitPrice,
              costPrice: unitCost,
              total: unitPrice * (isNaN(qty) ? 0 : qty)
            };
          });

          const invalidQtyItem = newItems.find(it => !it.quantity || it.quantity < 1);
          if (invalidQtyItem) {
            res.writeHead(400);
            res.end(JSON.stringify({
              success: false,
              error: `Quantité invalide pour "${(invalidQtyItem.productName || 'Article').trim()}" (minimum 1 pièce).`
            }));
            return;
          }

          // Compute old order quantities (only restore if order wasn't already ANNULE)
          const oldQtyByProduct = {};
          if (oldOrder.status !== 'ANNULE') {
            (oldOrder.items || []).forEach(it => {
              const pid = parseInt(it.productId);
              if (!Number.isNaN(pid)) {
                oldQtyByProduct[pid] = (oldQtyByProduct[pid] || 0) + (parseInt(it.quantity, 10) || 0);
              }
            });
          }

          // Validate cumulative new quantities against (current stock + old order qty)
          const newQtyByProduct = {};
          newItems.forEach(it => {
            if (!Number.isNaN(it.productId)) {
              newQtyByProduct[it.productId] = (newQtyByProduct[it.productId] || 0) + it.quantity;
            }
          });

          const editStockErrors = [];
          Object.keys(newQtyByProduct).forEach(pidStr => {
            const pid = parseInt(pidStr, 10);
            const reqQty = newQtyByProduct[pid];
            const prod = db.products.find(p => p.id === pid);
            if (prod) {
              const effectiveAvail = (prod.stock || 0) + (oldQtyByProduct[pid] || 0);
              if (reqQty > effectiveAvail) {
                editStockErrors.push(`"${(prod.name || 'Article').trim()}" : ${reqQty} pcs demandées alors que seulement ${effectiveAvail} pcs sont disponibles`);
              }
            }
          });

          if (editStockErrors.length > 0) {
            res.writeHead(400);
            res.end(JSON.stringify({
              success: false,
              error: 'Stock insuffisant (seuil dépassé) — ' + editStockErrors.join(' ; ')
            }));
            return;
          }

          // Revert old items stock (only if not already cancelled)
          if (oldOrder.status !== 'ANNULE') {
            (oldOrder.items || []).forEach(it => {
              const p = db.products.find(prod => prod.id === parseInt(it.productId));
              if (p) p.stock = (p.stock || 0) + (parseInt(it.quantity, 10) || 0);
            });
          }
          // Deduct new items stock (only if updated order is not cancelled)
          if (updated.status !== 'ANNULE') {
            newItems.forEach(it => {
              const p = db.products.find(prod => prod.id === parseInt(it.productId));
              if (p) p.stock = Math.max(0, (p.stock || 0) - it.quantity);
            });
          }
          updated.items = newItems;
          const totalItems = newItems.reduce((sum, it) => sum + it.total, 0);
          updated.totalItems = totalItems;
          updated.totalOrder = totalItems + (updated.deliveryFeePayer === 'CLIENT' ? (parseFloat(updated.deliveryFee) || 0) : 0);
          updated.remainingAmount = Math.max(0, updated.totalOrder - (updated.amountPaid || 0));
          if (updated.remainingAmount === 0 && (updated.amountPaid || 0) > 0) updated.paymentStatus = 'PAYE';
          else if ((updated.amountPaid || 0) > 0 && updated.remainingAmount > 0) updated.paymentStatus = 'PARTIEL';
          else if ((updated.amountPaid || 0) === 0 && updated.remainingAmount > 0) updated.paymentStatus = 'IMPAYE';

          // Recalculer les marges brute et nette
          const totalCostOfItems = newItems.reduce((sum, it) => sum + ((it.costPrice || 0) * it.quantity), 0);
          updated.marginGross = totalItems - totalCostOfItems;
          updated.marginNet = updated.marginGross - (updated.deliveryFeePayer === 'BOUTIQUE' ? (parseFloat(updated.deliveryFee) || 0) : 0);
        }

        // If status changed to LIVRE or payment marked as paid
        if (data.status === 'LIVRE' && oldOrder.status !== 'LIVRE') {
          const toCollect = (oldOrder.remainingAmount !== undefined) ? oldOrder.remainingAmount : (oldOrder.paymentStatus === 'PAYE' ? 0 : updated.totalOrder);
          if (toCollect > 0) {
            const nowStr = new Date().toISOString().replace('T', ' ').substring(0, 19);
            db.cashTransactions.push({
              id: db.cashTransactions.length + 1,
              dateTime: nowStr,
              user: 'Ange Ines',
              retrait: 0,
              depot: 0,
              encaissement: toCollect,
              creditClient: '',
              ecart: 0,
              total: 0,
              commentaires: 'Vente ' + updated.id + ' - ' + updated.customerName + ' (Encaissé à la livraison)'
            });
            recalculateCash(db);
            if (!updated.payments) updated.payments = [];
            updated.payments.push({
              amount: toCollect,
              method: updated.paymentMethod || 'ESPECES',
              date: nowStr,
              note: 'Paiement à la livraison'
            });
            updated.amountPaid = (updated.amountPaid || 0) + toCollect;
            updated.remainingAmount = 0;
            updated.paymentStatus = 'PAYE';
          }
        }

        // If cancelled, restore stock
        if (data.status === 'ANNULE' && oldOrder.status !== 'ANNULE') {
          oldOrder.items.forEach(it => {
            const p = db.products.find(prod => prod.id === parseInt(it.productId));
            if (p) p.stock = (p.stock || 0) + (parseInt(it.quantity) || 0);
          });
        }

        db.orders[idx] = updated;
        await saveDb(db);
        res.writeHead(200);
        res.end(JSON.stringify({ success: true, order: updated, currentCash: db.settings.currentCash }));
      } else {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'Order not found' }));
      }
      return;
    }

    // DELETE ORDER
    if (pathname.match(/^\/api\/orders\/[^\/]+$/) && req.method === 'DELETE') {
      const orderId = pathname.split('/')[3];
      const idx = db.orders.findIndex(o => o.id === orderId);
      if (idx !== -1) {
        const order = db.orders[idx];
        // Restore stock
        (order.items || []).forEach(it => {
          const p = db.products.find(prod => prod.id === parseInt(it.productId));
          if (p) p.stock = (p.stock || 0) + (parseInt(it.quantity) || 0);
        });
        db.orders.splice(idx, 1);
        await saveDb(db);
        res.writeHead(200);
        res.end(JSON.stringify({ success: true }));
      } else {
        res.writeHead(404);
        res.end(JSON.stringify({ success: false, error: 'Commande non trouvée' }));
      }
      return;
    }

    // --- DELIVERY PERSONS ---
    if (pathname === '/api/delivery-persons' && req.method === 'GET') {
      res.writeHead(200);
      res.end(JSON.stringify(db.deliveryPersons));
      return;
    }

    if (pathname === '/api/delivery-persons' && req.method === 'POST') {
      const data = await parseBody(req);
      const newDP = {
        id: db.deliveryPersons.length > 0 ? Math.max(...db.deliveryPersons.map(d => d.id)) + 1 : 1,
        name: data.name || 'Nouveau Livreur',
        phone: data.phone || '',
        zone: data.zone || 'Ville',
        status: data.status || 'Actif'
      };
      db.deliveryPersons.push(newDP);
      await saveDb(db);
      res.writeHead(201);
      res.end(JSON.stringify({ success: true, deliveryPerson: newDP }));
      return;
    }

    if (pathname.startsWith('/api/delivery-persons/') && req.method === 'PUT') {
      const id = parseInt(pathname.split('/')[3]);
      const data = await parseBody(req);
      const idx = db.deliveryPersons.findIndex(d => d.id === id);
      if (idx !== -1) {
        db.deliveryPersons[idx] = { ...db.deliveryPersons[idx], ...data, id };
        await saveDb(db);
        res.writeHead(200);
        res.end(JSON.stringify({ success: true, deliveryPerson: db.deliveryPersons[idx] }));
      } else {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'Delivery person not found' }));
      }
      return;
    }

    if (pathname.startsWith('/api/delivery-persons/') && req.method === 'DELETE') {
      const id = parseInt(pathname.split('/')[3]);
      db.deliveryPersons = db.deliveryPersons.filter(d => d.id !== id);
      await saveDb(db);
      res.writeHead(200);
      res.end(JSON.stringify({ success: true }));
      return;
    }

    // --- DELIVERY ZONES (TARIFS PAR QUARTIER LOMÉ) ---
    if (pathname === '/api/delivery-zones' && req.method === 'GET') {
      res.writeHead(200);
      res.end(JSON.stringify(db.deliveryZones || []));
      return;
    }

    if (pathname === '/api/delivery-zones' && req.method === 'POST') {
      const data = await parseBody(req);
      if (!db.deliveryZones) db.deliveryZones = [];
      const newZone = {
        id: db.deliveryZones.length > 0 ? Math.max(...db.deliveryZones.map(z => z.id)) + 1 : 1,
        name: data.name || 'Nouveau Quartier',
        price: parseFloat(data.price) || 1000,
        delai: data.delai || 'Livraison moto rapide',
        active: data.active !== false
      };
      db.deliveryZones.push(newZone);
      await saveDb(db);
      res.writeHead(201);
      res.end(JSON.stringify({ success: true, zone: newZone }));
      return;
    }

    if (pathname.startsWith('/api/delivery-zones/') && req.method === 'PUT') {
      const id = parseInt(pathname.split('/')[3]);
      const data = await parseBody(req);
      if (!db.deliveryZones) db.deliveryZones = [];
      const idx = db.deliveryZones.findIndex(z => z.id === id);
      if (idx !== -1) {
        db.deliveryZones[idx] = {
          ...db.deliveryZones[idx],
          ...data,
          price: data.price !== undefined ? parseFloat(data.price) : db.deliveryZones[idx].price,
          id
        };
        await saveDb(db);
        res.writeHead(200);
        res.end(JSON.stringify({ success: true, zone: db.deliveryZones[idx] }));
      } else {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'Zone not found' }));
      }
      return;
    }

    if (pathname.startsWith('/api/delivery-zones/') && req.method === 'DELETE') {
      const id = parseInt(pathname.split('/')[3]);
      if (!db.deliveryZones) db.deliveryZones = [];
      db.deliveryZones = db.deliveryZones.filter(z => z.id !== id);
      await saveDb(db);
      res.writeHead(200);
      res.end(JSON.stringify({ success: true }));
      return;
    }

    // --- TRIPS (DÉPLACEMENTS & FRAIS) ---
    if (pathname === '/api/trips' && req.method === 'GET') {
      res.writeHead(200);
      res.end(JSON.stringify(db.trips));
      return;
    }

    if (pathname === '/api/trips' && req.method === 'POST') {
      const data = await parseBody(req);
      const nowIso = new Date().toISOString();
      const nowStr = data.date ? (data.date + ' ' + nowIso.substring(11, 19)) : nowIso.replace('T', ' ').substring(0, 19);
      const cost = parseFloat(data.cost) || 0;
      const category = data.category || 'DEPLACEMENT'; // DEPLACEMENT | SALAIRE | CHARGE
      const prefixLabel = category === 'SALAIRE' ? 'Salaire: ' : (category === 'CHARGE' ? 'Charge: ' : 'Déplacement: ');
      const newTrip = {
        id: db.trips.length > 0 ? Math.max(...db.trips.map(t => t.id)) + 1 : 1,
        dateTime: nowStr,
        category: category,
        description: data.description || (category === 'SALAIRE' ? 'Salaire Assistante / Équipe' : 'Frais de transport / Déplacement'),
        cost: cost,
        transportType: data.transportType || (category === 'SALAIRE' ? 'SALAIRE' : (category === 'CHARGE' ? 'CHARGE' : 'TAXI_MOTO')),
        relatedSupplierOrder: data.relatedSupplierOrder || '',
        notes: data.notes || ''
      };
      db.trips.unshift(newTrip);

      // Record in cash register as withdrawal
      const nextCashId = db.cashTransactions.length > 0 ? Math.max(...db.cashTransactions.map(c => c.id || 0)) + 1 : 1;
      db.cashTransactions.push({
        id: nextCashId,
        dateTime: nowStr,
        user: data.user || 'Ange Ines',
        retrait: cost,
        depot: 0,
        encaissement: 0,
        creditClient: '',
        ecart: 0,
        total: 0,
        category: category,
        fromTrip: true,
        tripId: newTrip.id,
        commentaires: prefixLabel + newTrip.description
      });
      recalculateCash(db);
      await saveDb(db);

      res.writeHead(201);
      res.end(JSON.stringify({ success: true, trip: newTrip }));
      return;
    }

        // --- TRIP DELETION ---
    if (pathname.startsWith('/api/trips/') && req.method === 'DELETE') {
      const id = parseInt(pathname.split('/').pop());
      const idx = db.trips.findIndex(t => t.id === id);
      if (idx !== -1) {
        const trip = db.trips[idx];
        const cashIdx = db.cashTransactions.findIndex(c => c.tripId === trip.id || (c.retrait === trip.cost && c.dateTime === trip.dateTime));
        if (cashIdx !== -1) {
          db.cashTransactions.splice(cashIdx, 1);
          recalculateCash(db);
        }
        db.trips.splice(idx, 1);
        await saveDb(db);
        res.writeHead(200);
        res.end(JSON.stringify({ success: true, currentCash: db.settings.currentCash }));
      } else {
        res.writeHead(404);
        res.end(JSON.stringify({ success: false, error: 'Not found' }));
      }
      return;
    }

    // --- CASH TRANSACTIONS (CAISSE) ---
    if (pathname === '/api/cash' && req.method === 'GET') {
      res.writeHead(200);
      res.end(JSON.stringify({
        currentCash: db.settings.currentCash,
        transactions: db.cashTransactions
      }));
      return;
    }

    if (pathname === '/api/cash' && req.method === 'POST') {
      const data = await parseBody(req);
      const nowIso = new Date().toISOString();
      const nowStr = data.date ? (data.date + ' ' + nowIso.substring(11, 19)) : nowIso.replace('T', ' ').substring(0, 19);
      const nextCashId = db.cashTransactions.length > 0 ? Math.max(...db.cashTransactions.map(c => c.id || 0)) + 1 : 1;
      const newTx = {
        id: nextCashId,
        dateTime: nowStr,
        user: data.user || 'Ange Ines',
        retrait: parseFloat(data.retrait) || 0,
        depot: parseFloat(data.depot) || 0,
        encaissement: parseFloat(data.encaissement) || 0,
        creditClient: data.creditClient || '',
        ecart: parseFloat(data.ecart) || 0,
        total: 0,
        category: data.category || '',
        commentaires: data.commentaires || ''
      };
      db.cashTransactions.push(newTx);
      recalculateCash(db);
      await saveDb(db);
      res.writeHead(201);
      res.end(JSON.stringify({ success: true, transaction: newTx, currentCash: db.settings.currentCash }));
      return;
    }

    // --- SETTINGS ---
    if (pathname === '/api/settings' && req.method === 'GET') {
      res.writeHead(200);
      res.end(JSON.stringify(db.settings));
      return;
    }

    if (pathname === '/api/settings' && req.method === 'POST') {
      const data = await parseBody(req);
      db.settings = { ...db.settings, ...data };
      if (data.whatsappNumber) {
        const clean = data.whatsappNumber.replace(/[^0-9]/g, '');
        const code = (data.whatsappCountryCode || db.settings.whatsappCountryCode || '228').replace(/[^0-9]/g, '');
        db.settings.fullWhatsapp = code + clean;
      }
      await saveDb(db);
      res.writeHead(200);
      res.end(JSON.stringify({ success: true, settings: db.settings }));
      return;
    }

    // 404 for unknown API
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'Endpoint not found' }));
    return;
  }

  // --- STATIC FILES ---
  if (pathname === '/' || pathname === '/index.html') {
    pathname = '/index.html';
  } else if (pathname === '/admin' || pathname === '/admin.html') {
    pathname = '/admin.html';
  }

  const filePath = path.join(PUBLIC_DIR, pathname);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  fs.readFile(filePath, (err, content) => {
    if (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>404 Non trouvé</h1><p>Page introuvable sur Maison Angy.</p>');
      } else {
        res.writeHead(500);
        res.end('Erreur serveur: ' + err.code);
      }
    } else {
      const headers = { 'Content-Type': contentType };
      if (ext === '.html' || pathname === '/admin' || pathname === '/admin.html' || pathname === '/' || pathname === '/index.html' || pathname === '/sw.js') {
        headers['Cache-Control'] = 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0';
        headers['Pragma'] = 'no-cache';
        headers['Expires'] = '0';
        headers['Surrogate-Control'] = 'no-store';
      }
      res.writeHead(200, headers);
      res.end(content);
    }
  });
  } catch (globalErr) {
    console.error('CRITICAL ERROR IN REQUEST:', globalErr);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Internal Server Error' }));
    }
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('==================================================');
  console.log('  MAISON ANGY - SERVEUR OPERATIONNEL');
  console.log('  Site Vitrine Client : http://localhost:' + PORT);
  console.log('  Back-Office Admin   : http://localhost:' + PORT + '/admin');
  console.log('==================================================');
});
