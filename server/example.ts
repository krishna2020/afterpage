import type { Question, Slide } from './db.ts';

// Demo book every reader starts with. Paraphrased, not quoted.
export const EXAMPLE: {
  title: string; author: string; story: Slide[]; quiz: Question[];
  cards: { page: string; passage: string; takeaway: string; tags: string[] }[];
} = {
title: 'Meditations', author: 'Marcus Aurelius',
cards:[
{page:'Book 2',passage:'Start each morning by telling yourself that you will meet meddling, ungrateful and difficult people.',takeaway:'Expect friction from people ahead of time, so it does not knock you off course.',tags:['expectations','people']},
{page:'Book 4',passage:'Loss is only change, and change is how nature works.',takeaway:'Treat change as the normal state of things, not as a disruption.',tags:['change']},
{page:'Book 5',passage:'What stands in the way of the work becomes the work.',takeaway:'An obstacle is material to work with, not a reason to stop.',tags:['obstacles']},
{page:'Book 8',passage:'You have power over your own mind, not over outside events.',takeaway:'Put effort into your response. It is the only part you own.',tags:['control']}],
story:[
{title:'A ruler writes notes to himself',body:'These are private reminders from someone with a hard job, written to steady his own mind. They were never meant as a lecture.'},
{title:'Plan for difficult people',body:'He begins the day expecting rudeness and ingratitude. With the surprise removed, there is less to be angry about.'},
{title:'Change is the default',body:'Loss and change are the same process seen from two sides. Resisting it is resisting how the world works.'},
{title:'The obstacle is the work',body:'Whatever blocks the task becomes the next task. Nothing is wasted, because the block is something to practise on.'},
{title:'Own your response',body:'Events sit outside your control and your judgement sits inside it. Spend your effort where you have a say.'}],
quiz:[
{q:'Why does he rehearse meeting difficult people each morning?',options:['To decide who to avoid that day','So their behaviour does not catch him off guard','To prepare arguments against them','To remind himself he is better than them'],answer:1,why:'Expecting friction removes the surprise, which is most of what makes it upsetting.'},
{q:'How do these cards treat an obstacle?',options:['As a sign to change goals','As bad luck to wait out','As the next piece of work','As someone else\'s fault'],answer:2,why:'What blocks the work becomes the work.'},
{q:'Which of these does he say you control?',options:['Other people\'s opinions','Outcomes of your plans','Your own judgement and response','How long things last'],answer:2,why:'The mind is yours. Outside events are not.'}]};
