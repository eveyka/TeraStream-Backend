const express = require('express');
const router = express.Router();
const { db } = require('../config/firebase');
const { checkAuth } = require('../middleware/auth');

// 1. POST /api/support/ticket
// Submit support, contact, feedback, or bug ticket
router.post('/ticket', checkAuth(false), async (req, res) => {
  const { name, email, subject, message, type } = req.body;
  const uid = req.user ? req.user.uid : 'guest';

  if (!email || !subject || !message || !type) {
    return res.status(400).json({ status: 'error', message: 'Email, subject, message, and type (contact|feedback|bug) are required.' });
  }

  try {
    const ticketId = `tk_${Date.now()}`;
    const ticket = {
      id: ticketId,
      uid: uid !== 'guest' ? uid : null,
      name: name || req.user?.username || 'Guest',
      email: email.trim(),
      subject: subject.trim(),
      message: message.trim(),
      type, // 'contact' | 'feedback' | 'bug'
      status: 'open',
      createdAt: new Date()
    };

    await db.collection('supportTickets').doc(ticketId).set(ticket);

    res.status(201).json({
      status: 'success',
      message: 'Support ticket submitted successfully.',
      data: ticket
    });
  } catch (error) {
    console.error('[Support API] Ticket creation error:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to create support ticket.' });
  }
});

// 2. GET /api/support/tickets
// Get tickets list
router.get('/tickets', checkAuth(true), async (req, res) => {
  const uid = req.user.uid;
  const role = req.user.role;

  try {
    let snapshot;
    if (role === 'admin') {
      // Admin can see all tickets
      snapshot = await db.collection('supportTickets').get();
    } else {
      // User sees their own tickets
      snapshot = await db.collection('supportTickets').where('uid', '==', uid).get();
    }

    const tickets = [];
    snapshot.forEach(doc => {
      tickets.push(doc.data());
    });

    // Sort by date descending
    tickets.sort((a, b) => {
      const dateA = a.createdAt?._seconds || new Date(a.createdAt).getTime();
      const dateB = b.createdAt?._seconds || new Date(b.createdAt).getTime();
      return dateB - dateA;
    });

    res.json({
      status: 'success',
      data: tickets
    });
  } catch (error) {
    console.error('[Support API] Get error:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to retrieve tickets.' });
  }
});

// 3. PUT /api/support/tickets/:id/reply
// Admin replies to a ticket
router.put('/tickets/:id/reply', checkAuth(true), async (req, res) => {
  const ticketId = req.params.id;
  const { adminReply, status } = req.body; // status can be 'answered' or 'closed'

  if (req.user.role !== 'admin') {
    return res.status(403).json({ status: 'error', message: 'Forbidden. Admin access required.' });
  }

  if (!adminReply) {
    return res.status(400).json({ status: 'error', message: 'Admin reply content is required.' });
  }

  try {
    const ticketRef = db.collection('supportTickets').doc(ticketId);
    const doc = await ticketRef.get();

    if (!doc.exists) {
      return res.status(404).json({ status: 'error', message: 'Ticket not found.' });
    }

    const updatedData = {
      adminReply: adminReply.trim(),
      status: status || 'answered',
      repliedAt: new Date(),
      repliedBy: req.user.username || 'System Admin'
    };

    await ticketRef.update(updatedData);

    res.json({
      status: 'success',
      message: 'Ticket replied successfully.',
      data: { ...doc.data(), ...updatedData }
    });
  } catch (error) {
    console.error('[Support API] Reply error:', error.message);
    res.status(500).json({ status: 'error', message: 'Failed to reply to ticket.' });
  }
});

module.exports = router;
