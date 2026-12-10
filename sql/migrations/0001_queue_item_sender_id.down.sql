-- down of 0001_queue_item_sender_id: restores schema version 0 ('baseline')
ALTER TABLE "queue_item" DROP COLUMN "sender_id";
