-- Plano que o atleta realmente seguia (do calendario-corrida), dia a dia. Só leitura pelo app;
create table planned_history (
  date date primary key,
  type text not null,
  title text not null,
  detail jsonb not null default '[]'
);
