-- How a campaign's first DM looks, and what follows a tap.
--
-- 'link'          today's behaviour: the private reply carries the text and the link.
-- 'button'        the private reply carries the text and one button. The tap is the
--                 person writing to us, which opens the 24-hour window; the answer to
--                 it is a card (image, title, subtitle, link button).
-- 'button_follow' as 'button', but the card only goes to people who follow the
--                 account; anyone else gets a follow prompt with a re-check button.
--
-- Every existing campaign stays 'link'. The text columns are NULL until set, and
-- NULL means "use the built-in default" at send time.
ALTER TABLE campaigns ADD COLUMN dm_style TEXT NOT NULL DEFAULT 'link';
ALTER TABLE campaigns ADD COLUMN button_label TEXT;
ALTER TABLE campaigns ADD COLUMN card_title TEXT;
ALTER TABLE campaigns ADD COLUMN card_subtitle TEXT;
ALTER TABLE campaigns ADD COLUMN card_button_label TEXT;
ALTER TABLE campaigns ADD COLUMN card_image_url TEXT;
ALTER TABLE campaigns ADD COLUMN follow_prompt TEXT;
ALTER TABLE campaigns ADD COLUMN follow_button_label TEXT;
