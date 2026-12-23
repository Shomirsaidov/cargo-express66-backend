-- =====================================================================
-- Новая роль: dushanbe_operator — сотрудник склада в Душанбе (сортировка).
-- Выполнить ОДИН раз в Supabase → SQL Editor.
-- Без этой миграции назначить пользователю новую роль не получится
-- (CHECK-ограничение на customers.role пропускает только старые роли).
-- =====================================================================

ALTER TABLE public.customers DROP CONSTRAINT IF EXISTS customers_role_check;

ALTER TABLE public.customers
  ADD CONSTRAINT customers_role_check
  CHECK (role IN ('customer', 'warehouse_employee', 'dushanbe_operator', 'admin'));
