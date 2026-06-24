const admin = require('firebase-admin');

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

// Test
const currentDoc = {
  id: 'cookie_1',
  name: 'Test Cookie',
  requestCount: 15,
  failCount: 3,
  toDelete: 'some value'
};

const updates = {
  requestCount: admin.firestore.FieldValue.increment(1),
  failCount: 0,
  toDelete: admin.firestore.FieldValue.delete(),
  newField: 'hello'
};

const updatedDoc = processFieldValue(currentDoc, updates);
console.log('Resulting Doc:', updatedDoc);
