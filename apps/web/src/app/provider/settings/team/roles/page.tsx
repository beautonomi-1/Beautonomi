"use client";

import { useTranslation } from "@beautonomi/i18n";
import React, { useState, useEffect } from "react";
import { SettingsDetailLayout } from "@/components/provider/SettingsDetailLayout";
import { SectionCard } from "@/components/provider/SectionCard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Plus, Edit, Trash2, Shield } from "lucide-react";
import EmptyState from "@/components/ui/empty-state";
import { fetcher } from "@/lib/http/fetcher";
import { toast } from "sonner";
import LoadingTimeout from "@/components/ui/loading-timeout";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Separator } from "@/components/ui/separator";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  financeLockedBySettings,
  setStaffPermissionGroup,
  toggleStaffPermission,
} from "@/lib/auth/permission-editor";

interface Role {
  id: string;
  name: string;
  description?: string | null;
  permissions: Record<string, boolean | string>;
  is_active: boolean;
}

const permissionCategories = [
  { id: "view_calendar", category: "calendar" },
  { id: "create_appointments", category: "calendar" },
  { id: "edit_appointments", category: "calendar" },
  { id: "cancel_appointments", category: "calendar" },
  { id: "delete_appointments", category: "calendar" },
  { id: "view_sales", category: "till" },
  { id: "create_sales", category: "till" },
  { id: "process_payments", category: "till" },
  { id: "issue_refunds", category: "till" },
  { id: "view_reports", category: "books" },
  { id: "manage_finance", category: "books" },
  { id: "manage_payroll", category: "books" },
  { id: "view_own_earnings", category: "books" },
  { id: "view_services", category: "catalogue" },
  { id: "edit_services", category: "catalogue" },
  { id: "view_products", category: "catalogue" },
  { id: "edit_products", category: "catalogue" },
  { id: "view_team", category: "team" },
  { id: "manage_team", category: "team" },
  { id: "view_settings", category: "settings" },
  { id: "edit_settings", category: "settings" },
  { id: "view_clients", category: "clients" },
  { id: "edit_clients", category: "clients" },
  { id: "view_reviews", category: "engagement" },
  { id: "edit_reviews", category: "engagement" },
  { id: "view_client_ratings", category: "engagement" },
  { id: "rate_clients", category: "engagement" },
  { id: "view_messages", category: "engagement" },
  { id: "send_messages", category: "engagement" },
  { id: "create_explore_posts", category: "engagement" },
  { id: "manage_marketing", category: "engagement" },
] as const;

function booleansFromRolePermissions(
  raw: Record<string, boolean | string> | undefined,
): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  permissionCategories.forEach((perm) => {
    out[perm.id] = raw?.[perm.id] === true;
  });
  if (out.edit_settings) out.manage_finance = true;
  return out;
}

function calendarScopeFromRolePermissions(
  raw: Record<string, boolean | string> | undefined,
): "own" | "all" {
  return raw?.calendar_scope === "all" ? "all" : "own";
}

export default function RolesSettings() {
  const { t } = useTranslation();
  const [roles, setRoles] = useState<Role[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [editingRole, setEditingRole] = useState<Role | null>(null);
  const [formData, setFormData] = useState({
    name: "",
    description: "",
    permissions: {} as Record<string, boolean>,
    calendar_scope: "own" as "own" | "all",
    is_active: true,
  });

  useEffect(() => {
    loadRoles();
  }, []);

  const loadRoles = async () => {
    try {
      setIsLoading(true);
      const response = await fetcher.get<{ data: Role[] }>("/api/provider/roles");
      setRoles(response.data || []);
    } catch (error: any) {
      console.error("Error loading roles:", error);
      toast.error(t("web.provider.settings.pages.team/roles.failedToLoadRoles"));
    } finally {
      setIsLoading(false);
    }
  };

  const handleCreate = () => {
    setEditingRole(null);
    const initialPermissions: Record<string, boolean> = {};
    permissionCategories.forEach((perm) => {
      initialPermissions[perm.id] = false;
    });
    setFormData({
      name: "",
      description: "",
      permissions: initialPermissions,
      calendar_scope: "own",
      is_active: true,
    });
    setIsDialogOpen(true);
  };

  const handleEdit = (role: Role) => {
    setEditingRole(role);
    setFormData({
      name: role.name,
      description: role.description || "",
      permissions: booleansFromRolePermissions(role.permissions),
      calendar_scope: calendarScopeFromRolePermissions(role.permissions),
      is_active: role.is_active,
    });
    setIsDialogOpen(true);
  };

  const handleDelete = async (id: string) => {
    if (!confirm(t("web.provider.settings.pages.team/roles.deleteConfirm"))) return;

    try {
      await fetcher.delete(`/api/provider/roles/${id}`);
      toast.success(t("web.provider.settings.pages.team/roles.roleDeleted"));
      loadRoles();
    } catch (error: any) {
      toast.error(error.message || t("web.provider.settings.pages.team/roles.failedToDelete"));
    }
  };

  const handleSave = async () => {
    try {
      if (!formData.name.trim()) {
        toast.error(t("web.provider.settings.pages.team/roles.roleNameIsRequired"));
        return;
      }

      if (editingRole) {
        await fetcher.patch(`/api/provider/roles/${editingRole.id}`, {
          name: formData.name.trim(),
          description: formData.description.trim() || null,
          permissions: formData.permissions,
          calendar_scope: formData.calendar_scope,
          is_active: formData.is_active,
        });
        toast.success(t("web.provider.settings.pages.team/roles.roleUpdated"));
      } else {
        await fetcher.post("/api/provider/roles", {
          name: formData.name.trim(),
          description: formData.description.trim() || null,
          permissions: formData.permissions,
          calendar_scope: formData.calendar_scope,
          is_active: formData.is_active,
        });
        toast.success(t("web.provider.settings.pages.team/roles.roleCreated"));
      }
      setIsDialogOpen(false);
      loadRoles();
    } catch (error: any) {
      toast.error(error.message || t("web.provider.settings.pages.team/roles.failedToSave"));
    }
  };

  const handlePermissionToggle = (permissionId: string) => {
    if (permissionId === "manage_finance" && financeLockedBySettings(formData.permissions)) return;
    setFormData({
      ...formData,
      permissions: toggleStaffPermission(formData.permissions, permissionId),
    });
  };

  const handleSelectAll = (category: string) => {
    const categoryPermissions = permissionCategories.filter((p) => p.category === category);
    const allEnabled = categoryPermissions.every((p) => formData.permissions[p.id]);
    setFormData({
      ...formData,
      permissions: setStaffPermissionGroup(
        formData.permissions,
        categoryPermissions.map((p) => p.id),
        !allEnabled,
      ),
    });
  };

  type Permission = (typeof permissionCategories)[number];
  const groupedPermissions = permissionCategories.reduce(
    (acc, perm) => {
      if (!acc[perm.category]) {
        acc[perm.category] = [];
      }
      acc[perm.category].push(perm);
      return acc;
    },
    {} as Record<string, Permission[]>,
  );

  const categoryLabels: Record<string, string> = {
    calendar: t("web.provider.settings.pages.team/roles.catCalendar"),
    till: t("web.provider.settings.pages.team/roles.catTill"),
    books: t("web.provider.settings.pages.team/roles.catBooks"),
    catalogue: t("web.provider.settings.pages.team/roles.catCatalogue"),
    team: t("web.provider.settings.pages.team/roles.catTeam"),
    settings: t("web.provider.settings.pages.team/roles.catSettings"),
    clients: t("web.provider.settings.pages.team/roles.catClients"),
    engagement: t("web.provider.settings.pages.team/roles.catEngagement"),
  };
  const permName = (id: string) => t(`web.provider.settings.pages.team/roles.perm.${id}`);

  const breadcrumbs = [
    { label: t("web.provider.common.breadcrumbHome"), href: "/" },
    { label: t("web.provider.common.breadcrumbProvider"), href: "/provider" },
    { label: t("web.provider.common.breadcrumbSettings"), href: "/provider/settings" },
    { label: t("web.provider.settings.pages.team/roles.team"), href: "/provider/settings/team/roles" },
    { label: t("web.provider.settings.pages.team/roles.roles") },
  ];

  if (isLoading) {
    return (
      <SettingsDetailLayout
        title={t("web.provider.settings.categories.team.items.roles.title")}
        subtitle={t("web.provider.settings.categories.team.items.roles.description")}
        breadcrumbs={breadcrumbs}
      >
        <SectionCard>
          <LoadingTimeout loadingMessage={t("web.provider.settings.pages.team/roles.loadingRoles")} />
        </SectionCard>
      </SettingsDetailLayout>
    );
  }

  return (
    <SettingsDetailLayout
      title={t("web.provider.settings.pages.team/roles.roles")}
      subtitle={t("web.provider.settings.pages.team/roles.configureTeamRoles")}
      breadcrumbs={breadcrumbs}
    >
      <div className="space-y-4 sm:space-y-6">
        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
          <div>
            <p className="text-sm text-gray-600">
{t("web.provider.settings.pages.team/roles.createAndManage")}
            </p>
          </div>
          <Button
            onClick={handleCreate}
            className="w-full sm:w-auto bg-primary hover:bg-primary-hover min-h-[44px] touch-manipulation"
          >
            <Plus className="w-4 h-4 me-2" />
            {t("web.provider.settings.pages.team/roles.addRole")}
          </Button>
        </div>

        {roles.length === 0 ? (
          <SectionCard className="p-8 sm:p-12">
            <EmptyState
              title={t("web.provider.settings.pages.team/roles.noRolesYet")}
              description={t("web.provider.settings.pages.team/roles.emptyHint")}
              action={{
                label: t("web.provider.settings.pages.team/roles.addRole"),
                onClick: handleCreate,
              }}
            />
          </SectionCard>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {roles.map((role) => {
              const permissionCount = Object.values(role.permissions || {}).filter((value) => value === true).length;
              return (
                <SectionCard key={role.id} className="p-4 sm:p-6">
                  <div className="flex items-start justify-between mb-3">
                    <div className="flex-1">
                      <div className="flex items-center gap-2 mb-1">
                        <Shield className="w-4 h-4 text-primary" />
                        <h3 className="font-semibold text-base sm:text-lg">{role.name}</h3>
                      </div>
                      {role.description && (
                        <p className="text-sm text-gray-600 mb-2">{role.description}</p>
                      )}
                      <div className="flex flex-wrap gap-2">
                        <Badge variant="outline" className="text-xs">
{t("web.provider.settings.pages.team/roles.permissionCount", { count: permissionCount })}
                        </Badge>
                        <Badge
                          className={role.is_active ? "bg-green-100 text-green-800" : "bg-gray-100 text-gray-800"}
                        >
{role.is_active ? t("web.provider.common.active") : t("web.provider.common.inactive")}
                        </Badge>
                      </div>
                    </div>
                  </div>
                  <div className="flex gap-2 mt-4">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => handleEdit(role)}
                      className="flex-1 min-h-[36px] touch-manipulation"
                    >
                      <Edit className="w-3 h-3 me-1" />
{t("web.provider.common.edit")}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => handleDelete(role.id)}
                      className="text-red-600 hover:text-red-700 flex-1 min-h-[36px] touch-manipulation"
                    >
                      <Trash2 className="w-3 h-3 me-1" />
{t("web.provider.common.delete")}
                    </Button>
                  </div>
                </SectionCard>
              );
            })}
          </div>
        )}
      </div>

      <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
        <DialogContent className="max-w-[95vw] sm:max-w-2xl max-h-[95vh] overflow-y-auto p-4 sm:p-6">
          <DialogHeader>
<DialogTitle>{editingRole ? t("web.provider.settings.pages.team/roles.editRole") : t("web.provider.settings.pages.team/roles.addRole")}</DialogTitle>
            <DialogDescription>
              {editingRole
                ? t("web.provider.settings.pages.team/roles.updateHint")
                : t("web.provider.settings.pages.team/roles.createHint")}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div>
<Label htmlFor="name">{t("web.provider.common.nameRequired")}</Label>
              <Input
                id="name"
                value={formData.name}
                onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                placeholder={t("web.provider.settings.pages.team/roles.eGManagerStaffReceptionist")}
                className="mt-1.5 min-h-[44px] touch-manipulation"
                required
              />
            </div>
            <div>
<Label htmlFor="description">{t("web.provider.common.description")}</Label>
              <Textarea
                id="description"
                value={formData.description}
                onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                placeholder={t("web.provider.settings.pages.team/roles.optionalDescription")}
                rows={3}
                className="mt-1.5"
              />
            </div>

            <div>
              <Label className="mb-2 block">
                {t("web.provider.settings.pages.team/permissions.calendarScope")}
              </Label>
              <Select
                value={formData.calendar_scope}
                onValueChange={(v) =>
                  setFormData({ ...formData, calendar_scope: v as "own" | "all" })
                }
              >
                <SelectTrigger className="min-h-[44px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="own">
                    {t("web.provider.settings.pages.team/permissions.calendarScopeOwn")}
                  </SelectItem>
                  <SelectItem value="all">
                    {t("web.provider.settings.pages.team/permissions.calendarScopeAll")}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>

            <Separator />

            <div>
<Label className="mb-3 block">{t("web.provider.settings.pages.team/permissions.permissions")}</Label>
              <div className="space-y-4 max-h-96 overflow-y-auto">
                {Object.entries(groupedPermissions).map(([category, perms]) => (
                  <div key={category} className="space-y-2">
                    <div className="flex items-center justify-between">
                      <h4 className="text-sm font-semibold">{categoryLabels[category] || category}</h4>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => handleSelectAll(category)}
                        className="text-xs min-h-[32px] touch-manipulation"
                      >
{perms.every((p) => formData.permissions[p.id]) ? t("web.provider.bookings.bulkActions.deselectAll") : t("web.provider.bookings.bulkActions.selectAll")}
                      </Button>
                    </div>
                    <div className="space-y-2 ps-4">
                      {perms.map((perm) => (
                        <div
                          key={perm.id}
                          className="flex items-center justify-between p-2 bg-gray-50 rounded-lg"
                        >
                          <div className="flex-1">
                            <Label htmlFor={perm.id} className="text-sm cursor-pointer">
{permName(perm.id)}
                            </Label>
                            {perm.id === "manage_finance" && financeLockedBySettings(formData.permissions) ? (
                              <p className="text-xs text-gray-500">
                                {t("web.provider.settings.pages.team/roles.financeLockedHint")}
                              </p>
                            ) : null}
                          </div>
                          <Switch
                            id={perm.id}
                            checked={formData.permissions[perm.id] || false}
                            disabled={
                              perm.id === "manage_finance" &&
                              financeLockedBySettings(formData.permissions)
                            }
                            onCheckedChange={() => handlePermissionToggle(perm.id)}
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <Separator />

            <div className="flex items-center gap-2">
              <input
                type="checkbox"
                id="is_active"
                checked={formData.is_active}
                onChange={(e) => setFormData({ ...formData, is_active: e.target.checked })}
                className="w-4 h-4"
              />
              <Label htmlFor="is_active" className="cursor-pointer">
{t("web.provider.common.active")}
              </Label>
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setIsDialogOpen(false)}
              className="min-h-[44px] touch-manipulation"
            >
{t("web.provider.common.cancel")}
            </Button>
            <Button
              onClick={handleSave}
              className="bg-primary hover:bg-primary-hover min-h-[44px] touch-manipulation"
            >
{editingRole ? t("web.provider.common.update") : t("web.provider.common.create")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsDetailLayout>
  );
}
