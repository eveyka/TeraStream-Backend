const admin = require('firebase-admin');
const serviceAccount = require('C:\\Users\\Rohan\\Downloads\\housie-e92ef-firebase-adminsdk-fbsvc-df55a6b62e.json');

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

const db = admin.firestore();

async function removePaypal() {
  const planRef = db.collection('plans').doc('lifetime');
  const doc = await planRef.get();
  if (!doc.exists) {
    console.log("Lifetime plan not found in database!");
    return;
  }
  
  await planRef.update({
    hasSecondaryBtn: admin.firestore.FieldValue.delete(),
    secBtnColor: admin.firestore.FieldValue.delete(),
    secBtnText: admin.firestore.FieldValue.delete()
  });
  
  console.log("Successfully removed PayPal fields from Lifetime plan in Firestore!");
}

removePaypal().catch(console.error);
