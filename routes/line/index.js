var express = require('express');
var router = express.Router() ;
const line = require('@line/bot-sdk');
const access = require('../../modules/auth/paid_tool_access');

const { makeReplyContent } = require('../../modules/line/manual_reply');
const { createConversationHandler } = require('../../modules/line/conversation');
const handleMessage = createConversationHandler();

const wrap = fn => (...args) => fn(...args).catch(args[2]) ;

router.post('/webhook', function(req, res, next) {
    const secret = process.env.LINE_CHANNEL_SECRET;
    if (!secret || !req.lineRawBody || !line.validateSignature(req.lineRawBody, secret, req.get('x-line-signature') || '')) return res.sendStatus(403);
    next();
}, wrap(async function(req, res, next) {
    
    try {
        const config = { 
            channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
            channelSecret: process.env.LINE_CHANNEL_SECRET,
        } ;

        const bot = new line.messagingApi.MessagingApiClient(config);

        const events = req.body.events ;

        for (const event of events) {

            if (event.type === 'message' && event.message?.type === 'text' &&
                typeof event.message.text === 'string' && event.message.text.length <= 50000) {
                await handleMessage(event, text => bot.replyMessage({
                    replyToken: event.replyToken,
                    messages: [{ type: 'text', text }],
                }));
            }
        }
    } catch (e) {

    }

    res.status(200).send("OK") ;
})) ;

router.post('/debug', access.requireAdmin, access.checkCSRF, access.limited, wrap(async function(req, res, next) {
    if (typeof req.body.prompt !== 'string' || req.body.prompt.length > 50000) return res.sendStatus(400);
    let content = await makeReplyContent(req.body.prompt) ;
          
    res.send(content) ;
})) ;

module.exports = router;
