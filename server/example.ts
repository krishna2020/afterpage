import type { Question, Story } from './db.ts';

// Demo book every reader starts with. Paraphrased, not quoted.
export const EXAMPLE: {
  title: string; author: string; quiz: Question[];
  // Beats name cards by their place in `cards`.
  story: { title: string; beats: { text: string; cards: number[] }[]; next: string };
  cards: { page: string; passage: string; takeaway: string; tags: string[] }[];
} = {
title: 'Meditations', author: 'Marcus Aurelius',
cards:[
{page:'Book 2',passage:'Start each morning by telling yourself that you will meet meddling, ungrateful and difficult people.',takeaway:'Expect friction from people ahead of time, so it does not knock you off course.',tags:['expectations','people']},
{page:'Book 4',passage:'Loss is only change, and change is how nature works.',takeaway:'Treat change as the normal state of things, not as a disruption.',tags:['change']},
{page:'Book 5',passage:'What stands in the way of the work becomes the work.',takeaway:'An obstacle is material to work with, not a reason to stop.',tags:['obstacles']},
{page:'Book 8',passage:'You have power over your own mind, not over outside events.',takeaway:'Put effort into your response. It is the only part you own.',tags:['control']}],
story:{title:'From bracing for people to owning your mind',beats:[
{text:'You started in Book 2 with an odd morning habit: he warns himself that difficult people are coming. It reads less like gloom and more like armour, taking the surprise out of the day.',cards:[0]},
{text:'By Book 4 the same move had widened. Not just rude people but loss itself, which you kept as plain change, the ordinary way things go. Bracing for people became accepting the world.',cards:[1]},
{text:'Book 5 turned that acceptance into action. If what blocks the work becomes the work, then the difficult person and the loss stop being interruptions and become the thing to practise on.',cards:[2]},
{text:'Book 8 tied the three together. Each one rests on a single split: events sit outside you and your response sits inside. Every card you kept is a way of spending effort on the inside part.',cards:[3]}],
next:'As you read on, watch for where he returns to that split between what happens and how you judge it. It runs under every line you have marked so far.'},
quiz:[
{q:'Why does he rehearse meeting difficult people each morning?',options:['To decide who to avoid that day','So their behaviour does not catch him off guard','To prepare arguments against them','To remind himself he is better than them'],answer:1,why:'Expecting friction removes the surprise, which is most of what makes it upsetting.'},
{q:'How do these cards treat an obstacle?',options:['As a sign to change goals','As bad luck to wait out','As the next piece of work','As someone else\'s fault'],answer:2,why:'What blocks the work becomes the work.'},
{q:'Which of these does he say you control?',options:['Other people\'s opinions','Outcomes of your plans','Your own judgement and response','How long things last'],answer:2,why:'The mind is yours. Outside events are not.'}]};

export const exampleStory = (cardIds: string[]): Story => ({
  ...EXAMPLE.story,
  beats: EXAMPLE.story.beats.map((b) => ({ text: b.text, cards: b.cards.map((i) => cardIds[i]).filter(Boolean) })),
});
