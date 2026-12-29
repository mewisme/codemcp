import { currentUser, visibleTasks } from "./filter.js";
import { tasks } from "./tasks.js";

const columns = ["To do", "In progress", "Done"];

function card({ title, owner, tag }) {
  return `
    <article class="card">
      <span class="tag ${tag.toLowerCase()}">${tag}</span>
      <h3>${title}</h3>
      <p class="owner ${owner.toLowerCase()}"><b>${owner[0]}</b>${owner}</p>
    </article>`;
}

function column(name, shown) {
  const cards = shown.filter((task) => task.status === name);
  return `
    <section>
      <h2>${name} <span>${cards.length}</span></h2>
      ${cards.map(card).join("")}
    </section>`;
}

export function boardHtml(onlyMine = false) {
  const shown = visibleTasks(tasks, onlyMine);
  return `
    <header>
      <h1>Task board</h1>
      <p class="count">${shown.length} tasks</p>
      <p class="owner ${currentUser.toLowerCase()}"><b>${currentUser[0]}</b>${currentUser}</p>
    </header>
    <div class="columns">${columns.map((name) => column(name, shown)).join("")}</div>`;
}

export function startBoard(root) {
  const draw = () => {
    root.innerHTML = boardHtml();
  };
  draw();
}
