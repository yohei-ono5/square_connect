-- パンツ商品の平置き採寸値。未採寸の項目はNULLのまま保存する。
alter table items
  add column p_waist numeric,
  add column p_rise numeric,
  add column p_inseam numeric,
  add column p_thigh numeric,
  add column p_hem numeric;

alter table items
  add constraint items_p_waist_range check (p_waist between 0 and 300),
  add constraint items_p_rise_range check (p_rise between 0 and 300),
  add constraint items_p_inseam_range check (p_inseam between 0 and 300),
  add constraint items_p_thigh_range check (p_thigh between 0 and 300),
  add constraint items_p_hem_range check (p_hem between 0 and 300);
