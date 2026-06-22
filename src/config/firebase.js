const admin = require('firebase-admin');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

let db;
let auth;
let isMock = false;

// Prepare directory for mock DB JSON files (use writeable /tmp on Vercel)
const mockDbDir = process.env.VERCEL 
  ? '/tmp/data' 
  : path.join(__dirname, '../../data');
if (!fs.existsSync(mockDbDir)) {
  fs.mkdirSync(mockDbDir, { recursive: true });
}

// Helper to read/write mock JSON files
const getMockCollectionFile = (collectionName) => path.join(mockDbDir, `${collectionName}.json`);
const readMockCollection = (name) => {
  const file = getMockCollectionFile(name);
  if (!fs.existsSync(file)) return [];
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return [];
  }
};
const writeMockCollection = (name, data) => {
  fs.writeFileSync(getMockCollectionFile(name), JSON.stringify(data, null, 2), 'utf8');
};

const hasFirebaseConfig = () => {
  return (
    process.env.FIREBASE_PROJECT_ID &&
    process.env.FIREBASE_CLIENT_EMAIL &&
    process.env.FIREBASE_PRIVATE_KEY
  ) || process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
};

if (hasFirebaseConfig()) {
  try {
    let serviceAccount;
    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    } else {
      let pkey = process.env.FIREBASE_PRIVATE_KEY;
      if (pkey) {
        pkey = pkey.trim().replace(/^["']|["']$/g, '').replace(/\\n/g, '\n');
      }
      serviceAccount = {
        projectId: process.env.FIREBASE_PROJECT_ID,
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
        privateKey: pkey,
      };
    }

    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount)
    });

    db = admin.firestore();
    auth = admin.auth();
    console.log('[Firebase] Initialized Real Firebase Admin SDK successfully.');
  } catch (error) {
    console.error('[Firebase] Failed to initialize real Firebase SDK. Swapping to Local Mock DB.', error.message);
    isMock = true;
  }
} else {
  console.warn('[Firebase WARNING] Credentials not found in .env. Initializing Local File-Based DB Fallback.');
  isMock = true;
}

if (isMock) {
  // Define Mock Auth and Firestore interfaces to avoid client app compile crashes
  auth = {
    verifyIdToken: async (token) => {
      // Decode simple JWT or check for mock token formats
      if (!token) throw new Error('No ID token provided');
      
      // Allow mock tokens to simulate login roles
      if (token.startsWith('mock-token-')) {
        const role = token.replace('mock-token-', ''); // e.g. 'mock-token-admin'
        return {
          uid: `mock-uid-${role}`,
          email: `${role}@terastream.com`,
          name: `Mock ${role.charAt(0).toUpperCase() + role.slice(1)}`,
          role: role, // 'guest' | 'user' | 'admin'
          email_verified: true
        };
      }
      
      // Fallback decode for base64 mock jwt
      try {
        const decodedStr = Buffer.from(token, 'base64').toString('utf8');
        const decoded = JSON.parse(decodedStr);
        return decoded;
      } catch (err) {
        throw new Error('Invalid authentication token');
      }
    },
    createUser: async (userProperties) => {
      const users = readMockCollection('users');
      const exists = users.find(u => u.email === userProperties.email);
      if (exists) throw new Error('Email already exists');
      
      const newUid = `uid-${Date.now()}`;
      const newUser = {
        uid: newUid,
        email: userProperties.email,
        displayName: userProperties.displayName || 'TeraStream User',
        disabled: false
      };
      users.push(newUser);
      writeMockCollection('users', users);
      return newUser;
    }
  };

  // Build a fluent mock firestore implementation
  const createMockDb = () => {
    const processFieldValue = (currentData, updates) => {
      const result = { ...currentData };
      for (const [key, value] of Object.entries(updates)) {
        if (value && value instanceof admin.firestore.FieldValue) {
          const type = value.constructor.name;
          if (type === 'NumericIncrementTransform') {
            const operand = typeof value.operand === 'number' ? value.operand : 0;
            result[key] = (result[key] || 0) + operand;
          } else if (type === 'DeleteTransform') {
            delete result[key];
          }
        } else {
          result[key] = value;
        }
      }
      return result;
    };

    const makeQueryObj = (collectionName, filters = [], orders = [], limitCount = null) => {
      const runQuery = () => {
        let items = readMockCollection(collectionName);
        
        // Apply Filters
        filters.forEach(f => {
          items = items.filter(item => {
            const val = item[f.field];
            if (f.op === '==') return val === f.value;
            if (f.op === 'array-contains') return Array.isArray(val) && val.includes(f.value);
            if (f.op === 'in') return Array.isArray(f.value) && f.value.includes(val);
            return true;
          });
        });

        // Apply Ordering
        orders.forEach(o => {
          items.sort((a, b) => {
            let valA = a[o.field];
            let valB = b[o.field];
            
            // Handle firebase Timestamp conversions
            if (valA && valA._seconds) valA = valA._seconds;
            if (valB && valB._seconds) valB = valB._seconds;

            if (valA < valB) return o.direction === 'desc' ? 1 : -1;
            if (valA > valB) return o.direction === 'desc' ? -1 : 1;
            return 0;
          });
        });

        // Limit
        if (limitCount !== null) {
          items = items.slice(0, limitCount);
        }

        return items;
      };

      const queryInstance = {
        where: (field, op, value) => makeQueryObj(collectionName, [...filters, { field, op, value }], orders, limitCount),
        orderBy: (field, direction = 'asc') => makeQueryObj(collectionName, filters, [...orders, { field, direction }], limitCount),
        limit: (num) => makeQueryObj(collectionName, filters, orders, num),
        get: async () => {
          const docs = runQuery().map(item => ({
            id: item.id || item.uid,
            data: () => item,
            exists: true
          }));
          return {
            docs,
            forEach: (cb) => docs.forEach(cb),
            empty: docs.length === 0,
            size: docs.length
          };
        }
      };
      return queryInstance;
    };

    return {
      collection: (name) => {
        return {
          doc: (id) => {
            const fileRef = getMockCollectionFile(name);
            const getDocData = () => {
              const list = readMockCollection(name);
              return list.find(item => (item.id === id || item.uid === id));
            };

            return {
              id,
              get: async () => {
                const data = getDocData();
                return {
                  id,
                  exists: !!data,
                  data: () => data
                };
              },
              set: async (data, options) => {
                const list = readMockCollection(name);
                const idx = list.findIndex(item => (item.id === id || item.uid === id));
                const currentData = idx !== -1 ? list[idx] : {};
                
                let mergedData = processFieldValue(currentData, data);
                if (id) {
                  if (name === 'users') mergedData.uid = id;
                  else mergedData.id = id;
                }

                if (idx !== -1) {
                  list[idx] = mergedData;
                } else {
                  list.push(mergedData);
                }
                writeMockCollection(name, list);
                return { writeTime: new Date() };
              },
              update: async (data) => {
                const list = readMockCollection(name);
                const idx = list.findIndex(item => (item.id === id || item.uid === id));
                if (idx === -1) throw new Error(`Document ${id} not found in ${name}`);
                list[idx] = processFieldValue(list[idx], data);
                writeMockCollection(name, list);
                return { writeTime: new Date() };
              },
              delete: async () => {
                let list = readMockCollection(name);
                list = list.filter(item => (item.id !== id && item.uid !== id));
                writeMockCollection(name, list);
                return { writeTime: new Date() };
              }
            };
          },
          add: async (data) => {
            const list = readMockCollection(name);
            const newId = `doc-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
            const newDoc = { id: newId, ...data };
            list.push(newDoc);
            writeMockCollection(name, list);
            return {
              id: newId,
              get: async () => ({
                id: newId,
                exists: true,
                data: () => newDoc
              })
            };
          },
          // Query operations
          where: (field, op, value) => makeQueryObj(name).where(field, op, value),
          orderBy: (field, direction) => makeQueryObj(name).orderBy(field, direction),
          limit: (num) => makeQueryObj(name).limit(num),
          get: async () => makeQueryObj(name).get()
        };
      }
    };
  };

  db = createMockDb();
}

module.exports = {
  db,
  auth,
  isMock,
  admin
};
