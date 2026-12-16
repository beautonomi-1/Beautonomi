"use client";

import { useTranslation } from "@beautonomi/i18n";

import React, { useState, useEffect, useCallback } from "react";
import { providerApi } from "@/lib/provider-portal/api";
import type { Resource, ResourceGroup } from "@/lib/provider-portal/types";
import { PageHeader } from "@/components/provider/PageHeader";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Plus, Edit, Trash2, Package, Users } from "lucide-react";
import LoadingTimeout from "@/components/ui/loading-timeout";
import EmptyState from "@/components/ui/empty-state";
import { SectionCard } from "@/components/provider/SectionCard";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { toast } from "sonner";
import { useProviderPortal } from "@/providers/provider-portal/ProviderPortalProvider";

export default function ResourcesPage() {
  const { selectedLocationId, provider } = useProviderPortal();
  const businessType = provider?.business_type as string | undefined;
  const houseCallOnly = businessType === "freelancer" || businessType === "mobile";
  const { t } = useTranslation();
  const [resources, setResources] = useState<Resource[]>([]);
  const [resourceGroups, setResourceGroups] = useState<ResourceGroup[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [activeTab, setActiveTab] = useState("resources");
  const [isResourceDialogOpen, setIsResourceDialogOpen] = useState(false);
  const [isGroupDialogOpen, setIsGroupDialogOpen] = useState(false);
  const [selectedResource, setSelectedResource] = useState<Resource | null>(null);
  const [selectedGroup, setSelectedGroup] = useState<ResourceGroup | null>(null);

  const loadData = useCallback(async () => {
    try {
      setIsLoading(true);
      const [resourcesData, groupsData] = await Promise.all([
        providerApi.listResources({
          location_id: selectedLocationId || undefined,
        }),
        providerApi.listResourceGroups(),
      ]);
      setResources(resourcesData);
      setResourceGroups(groupsData);
    } catch (error) {
      console.error("Failed to load resources:", error);
      toast.error(t("web.provider.resourcesPage.loadFailed"));
    } finally {
      setIsLoading(false);
    }
  }, [selectedLocationId]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleCreateResource = () => {
    setSelectedResource(null);
    setIsResourceDialogOpen(true);
  };

  const handleEditResource = (resource: Resource) => {
    setSelectedResource(resource);
    setIsResourceDialogOpen(true);
  };

  const handleDeleteResource = async (id: string) => {
    if (!confirm(t("web.provider.resourcesPage.deleteConfirm"))) return;

    try {
      await providerApi.deleteResource(id);
      toast.success(t("web.provider.resourcesPage.deleted"));
      loadData();
    } catch (error) {
      console.error("Failed to delete resource:", error);
      toast.error(t("web.provider.resourcesPage.deleteFailed"));
    }
  };

  const handleCreateGroup = () => {
    setSelectedGroup(null);
    setIsGroupDialogOpen(true);
  };

  const handleEditGroup = (group: ResourceGroup) => {
    setSelectedGroup(group);
    setIsGroupDialogOpen(true);
  };

  const handleDeleteGroup = async (id: string) => {
    if (!confirm(t("web.provider.resourcesPage.deleteGroupConfirm"))) return;

    try {
      await providerApi.deleteResourceGroup(id);
      toast.success(t("web.provider.resourcesPage.groupDeleted"));
      loadData();
    } catch (error) {
      console.error("Failed to delete resource group:", error);
      toast.error(t("web.provider.resourcesPage.deleteGroupFailed"));
    }
  };

  const getTypeColor = (type: Resource["type"]) => {
    switch (type) {
      case "room":
        return "bg-blue-100 text-blue-800";
      case "chair":
        return "bg-green-100 text-green-800";
      case "equipment":
        return "bg-purple-100 text-purple-800";
      default:
        return "bg-gray-100 text-gray-800";
    }
  };

  if (isLoading) {
    return <LoadingTimeout loadingMessage={t("web.provider.resourcesPage.loading")} />;
  }

  return (
    <div>
      <PageHeader
        title={t("web.provider.resourcesPage.title")}
        subtitle={t(
          houseCallOnly
            ? "web.provider.resourcesPage.subtitleFreelancer"
            : "web.provider.resourcesPage.subtitle",
        )}
      />

      <Tabs value={activeTab} onValueChange={setActiveTab} className="mt-6">
        <TabsList>
          <TabsTrigger value="resources">
            <Package className="w-4 h-4 me-2" />
            {t("web.provider.resourcesPage.title")}
          </TabsTrigger>
          <TabsTrigger value="groups">
            <Users className="w-4 h-4 me-2" />
            {t("web.provider.resourcesPage.resourceGroups")}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="resources" className="mt-6">
          <div className="mb-4 flex justify-end">
            <Button onClick={handleCreateResource} className="bg-primary hover:bg-primary-hover">
              <Plus className="w-4 h-4 me-2" />
              {t("web.provider.resourcesPage.addResource")}
            </Button>
          </div>

          {resources.length === 0 ? (
            <SectionCard className="p-12">
              <EmptyState
                title={t("web.provider.resourcesPage.emptyTitle")}
                description={t(
                  houseCallOnly
                    ? "web.provider.resourcesPage.emptyDescriptionFreelancer"
                    : "web.provider.resourcesPage.emptyDescription",
                )}
                action={{
                  label: t("web.provider.resourcesPage.addResource"),
                  onClick: handleCreateResource,
                }}
              />
            </SectionCard>
          ) : (
            <SectionCard className="p-0 overflow-hidden">
              {/* Mobile card layout */}
              <div className="md:hidden divide-y">
                {resources.map((resource) => (
                  <div key={resource.id} className="p-4 space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="font-medium">{resource.name}</p>
                        {resource.description && (
                          <p className="text-sm text-gray-500 line-clamp-2 mt-0.5">{resource.description}</p>
                        )}
                      </div>
                      {resource.is_active ? (
    <Badge className="bg-green-100 text-green-800 shrink-0">{t("web.provider.common.active")}</Badge>
                      ) : (
    <Badge className="bg-gray-100 text-gray-800 shrink-0">{t("web.provider.common.inactive")}</Badge>
                      )}
                    </div>

                    <div className="flex flex-wrap gap-2 text-sm">
                      <Badge className={getTypeColor(resource.type)}>
{t(`web.provider.resourcesPage.type${resource.type.charAt(0).toUpperCase()}${resource.type.slice(1)}`)}
                      </Badge>
                      <span className="text-gray-600">{t("web.provider.resourcesPage.capacity", { count: resource.capacity ?? 1 })}</span>
                    </div>

                    <div className="flex items-center gap-2 pt-1">
                      <Button
                        variant="outline"
                        size="sm"
                        className="min-h-[44px] flex-1"
                        onClick={() => handleEditResource(resource)}
                      >
                        <Edit className="w-4 h-4 me-1" />
                        {t("web.provider.common.edit")}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        className="min-h-[44px] text-red-600 hover:text-red-700"
                        onClick={() => handleDeleteResource(resource.id)}
                      >
                        <Trash2 className="w-4 h-4 me-1" />
                        {t("web.provider.common.delete")}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>

              {/* Desktop table layout */}
              <div className="hidden md:block overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t("web.provider.common.name")}</TableHead>
                      <TableHead>{t("web.provider.common.type")}</TableHead>
                      <TableHead>{t("web.provider.common.description")}</TableHead>
                      <TableHead>{t("web.provider.resourcesPage.capacityCol")}</TableHead>
                      <TableHead>{t("web.provider.common.statusLabel")}</TableHead>
                      <TableHead className="text-end">{t("web.provider.common.actions")}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {resources.map((resource) => (
                      <TableRow key={resource.id}>
                        <TableCell className="font-medium">{resource.name}</TableCell>
                        <TableCell>
                          <Badge className={getTypeColor(resource.type)}>
    {t(`web.provider.resourcesPage.type${resource.type.charAt(0).toUpperCase()}${resource.type.slice(1)}`)}
                          </Badge>
                        </TableCell>
                        <TableCell className="max-w-xs truncate">
{resource.description || t("web.provider.common.hyphen")}
                        </TableCell>
                        <TableCell>
{t("web.provider.resourcesPage.capacity", { count: resource.capacity ?? 1 })}
                        </TableCell>
                        <TableCell>
                          {resource.is_active ? (
<Badge className="bg-green-100 text-green-800">{t("web.provider.common.active")}</Badge>
                          ) : (
<Badge className="bg-gray-100 text-gray-800">{t("web.provider.common.inactive")}</Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-end">
                          <div className="flex items-center justify-end gap-2">
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => handleEditResource(resource)}
                            >
                              <Edit className="w-3 h-3 me-1" />
                              {t("web.provider.common.edit")}
                            </Button>
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => handleDeleteResource(resource.id)}
                              className="text-red-600 hover:text-red-700"
                            >
                              <Trash2 className="w-3 h-3 me-1" />
                              {t("web.provider.common.delete")}
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </SectionCard>
          )}
        </TabsContent>

        <TabsContent value="groups" className="mt-6">
          <div className="mb-4 flex justify-end">
            <Button onClick={handleCreateGroup} className="bg-primary hover:bg-primary-hover">
              <Plus className="w-4 h-4 me-2" />
              {t("web.provider.resourcesPage.addGroup")}
            </Button>
          </div>

          {resourceGroups.length === 0 ? (
            <SectionCard className="p-12">
              <EmptyState
                title={t("web.provider.resourcesPage.emptyGroupsTitle")}
                description={t("web.provider.resourcesPage.emptyGroupsDescription")}
                action={{
                  label: t("web.provider.resourcesPage.addGroup"),
                  onClick: handleCreateGroup,
                }}
              />
            </SectionCard>
          ) : (
            <SectionCard className="p-0 overflow-hidden">
              {/* Mobile card layout */}
              <div className="md:hidden divide-y">
                {resourceGroups.map((group) => (
                  <div key={group.id} className="p-4 space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="font-medium">{group.name}</p>
                        {group.description && (
                          <p className="text-sm text-gray-500 line-clamp-2 mt-0.5">{group.description}</p>
                        )}
                      </div>
                      {group.is_active ? (
    <Badge className="bg-green-100 text-green-800 shrink-0">{t("web.provider.common.active")}</Badge>
                      ) : (
    <Badge className="bg-gray-100 text-gray-800 shrink-0">{t("web.provider.common.inactive")}</Badge>
                      )}
                    </div>

                    <p className="text-sm text-gray-600">
{t("web.provider.resourcesPage.resourcesCount", { count: group.resource_ids.length })}
                    </p>

                    <div className="flex items-center gap-2 pt-1">
                      <Button
                        variant="outline"
                        size="sm"
                        className="min-h-[44px] flex-1"
                        onClick={() => handleEditGroup(group)}
                      >
                        <Edit className="w-4 h-4 me-1" />
                        {t("web.provider.common.edit")}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        className="min-h-[44px] text-red-600 hover:text-red-700"
                        onClick={() => handleDeleteGroup(group.id)}
                      >
                        <Trash2 className="w-4 h-4 me-1" />
                        {t("web.provider.common.delete")}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>

              {/* Desktop table layout */}
              <div className="hidden md:block overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t("web.provider.common.name")}</TableHead>
                      <TableHead>{t("web.provider.common.description")}</TableHead>
                      <TableHead>{t("web.provider.resourcesPage.title")}</TableHead>
                      <TableHead>{t("web.provider.common.statusLabel")}</TableHead>
                      <TableHead className="text-end">{t("web.provider.common.actions")}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {resourceGroups.map((group) => (
                      <TableRow key={group.id}>
                        <TableCell className="font-medium">{group.name}</TableCell>
                        <TableCell className="max-w-xs truncate">
{group.description || t("web.provider.common.hyphen")}
                        </TableCell>
                        <TableCell>
    {t("web.provider.resourcesPage.resourcesCount", { count: group.resource_ids.length })}
                        </TableCell>
                        <TableCell>
                          {group.is_active ? (
<Badge className="bg-green-100 text-green-800">{t("web.provider.common.active")}</Badge>
                          ) : (
<Badge className="bg-gray-100 text-gray-800">{t("web.provider.common.inactive")}</Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-end">
                          <div className="flex items-center justify-end gap-2">
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => handleEditGroup(group)}
                            >
                              <Edit className="w-3 h-3 me-1" />
                              {t("web.provider.common.edit")}
                            </Button>
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => handleDeleteGroup(group.id)}
                              className="text-red-600 hover:text-red-700"
                            >
                              <Trash2 className="w-3 h-3 me-1" />
                              {t("web.provider.common.delete")}
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </SectionCard>
          )}
        </TabsContent>
      </Tabs>

      <ResourceDialog
        open={isResourceDialogOpen}
        onOpenChange={setIsResourceDialogOpen}
        resource={selectedResource}
        locationId={selectedLocationId}
        onSuccess={loadData}
      />

      <ResourceGroupDialog
        open={isGroupDialogOpen}
        onOpenChange={setIsGroupDialogOpen}
        group={selectedGroup}
        resources={resources}
        onSuccess={loadData}
      />
    </div>
  );
}

// Resource Create/Edit Dialog
function ResourceDialog({
  open,
  onOpenChange,
  resource,
  locationId,
  onSuccess,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  resource: Resource | null;
  locationId: string | null;
  onSuccess: () => void;
}) {
  const { t } = useTranslation();
  const [formData, setFormData] = useState({
    name: "",
    type: "other" as Resource["type"],
    description: "",
    capacity: undefined as number | undefined,
    is_active: true,
    color: "#FF0077",
  });
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    if (open) {
      if (resource) {
        setFormData({
          name: resource.name,
          type: resource.type,
          description: resource.description || "",
          capacity: resource.capacity,
          is_active: resource.is_active,
          color: resource.color || "#FF0077",
        });
      } else {
        setFormData({
          name: "",
          type: "other",
          description: "",
          capacity: undefined,
          is_active: true,
          color: "#FF0077",
        });
      }
    }
  }, [open, resource]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);

    try {
      if (resource) {
        await providerApi.updateResource(resource.id, formData);
toast.success(t("web.provider.resourcesPage.updated"));
      } else {
        await providerApi.createResource({
          ...formData,
          location_id: locationId || undefined,
        });
toast.success(t("web.provider.resourcesPage.created"));
      }
      onSuccess();
      onOpenChange(false);
    } catch (error) {
      console.error("Failed to save resource:", error);
toast.error(t("web.provider.resourcesPage.saveFailed"));
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
<DialogTitle>{resource ? t("web.provider.resourcesPage.editTitle") : t("web.provider.resourcesPage.newTitle")}</DialogTitle>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
<Label htmlFor="name">{t("web.provider.resourcesPage.resourceName")}</Label>
            <Input
              id="name"
              value={formData.name}
              onChange={(e) => setFormData({ ...formData, name: e.target.value })}
              required
            />
          </div>

          <div>
<Label htmlFor="type">{t("web.provider.resourcesPage.typeRequired")}</Label>
            <Select
              value={formData.type}
              onValueChange={(value) =>
                setFormData({ ...formData, type: value as Resource["type"] })
              }
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="room">{t("web.provider.resourcesPage.typeRoom")}</SelectItem>
                <SelectItem value="chair">{t("web.provider.resourcesPage.typeChair")}</SelectItem>
                <SelectItem value="equipment">{t("web.provider.resourcesPage.typeEquipment")}</SelectItem>
                <SelectItem value="other">{t("web.provider.resourcesPage.typeOther")}</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div>
<Label htmlFor="description">{t("web.provider.common.description")}</Label>
            <Textarea
              id="description"
              value={formData.description}
              onChange={(e) => setFormData({ ...formData, description: e.target.value })}
              rows={3}
            />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
<Label htmlFor="capacity">{t("web.provider.resourcesPage.capacityCol")}</Label>
              <Input
                id="capacity"
                type="number"
                min={1}
                value={formData.capacity || ""}
                onChange={(e) =>
                  setFormData({
                    ...formData,
                    capacity: parseInt(e.target.value) || undefined,
                  })
                }
placeholder="1"
              />
              <p className="text-xs text-gray-500 mt-1">{t("web.provider.resourcesPage.capacityHint")}</p>
            </div>
            <div>
<Label htmlFor="color">{t("web.provider.resourcesPage.colorForCalendar")}</Label>
              <Input
                id="color"
                type="color"
                value={formData.color}
                onChange={(e) => setFormData({ ...formData, color: e.target.value })}
              />
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Checkbox
              id="is_active"
              checked={formData.is_active}
              onCheckedChange={(checked) =>
                setFormData({ ...formData, is_active: !!checked })
              }
            />
            <Label htmlFor="is_active" className="cursor-pointer">
              {t("web.provider.common.active")}
            </Label>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={isLoading}
            >
              {t("web.provider.common.cancel")}
            </Button>
            <Button
              type="submit"
              disabled={isLoading}
              className="bg-primary hover:bg-primary-hover"
            >
{isLoading ? t("web.provider.common.saving") : resource ? t("web.provider.common.update") : t("web.provider.common.create")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// Resource Group Create/Edit Dialog
function ResourceGroupDialog({
  open,
  onOpenChange,
  group,
  resources,
  onSuccess,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  group: ResourceGroup | null;
  resources: Resource[];
  onSuccess: () => void;
}) {
  const { t } = useTranslation();
  const [formData, setFormData] = useState({
    name: "",
    description: "",
    resource_ids: [] as string[],
    is_active: true,
  });
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    if (open) {
      if (group) {
        setFormData({
          name: group.name,
          description: group.description || "",
          resource_ids: group.resource_ids,
          is_active: group.is_active,
        });
      } else {
        setFormData({
          name: "",
          description: "",
          resource_ids: [],
          is_active: true,
        });
      }
    }
  }, [open, group]);

  const handleToggleResource = (resourceId: string) => {
    setFormData((prev) => ({
      ...prev,
      resource_ids: prev.resource_ids.includes(resourceId)
        ? prev.resource_ids.filter((id) => id !== resourceId)
        : [...prev.resource_ids, resourceId],
    }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);

    try {
      if (group) {
        await providerApi.updateResourceGroup(group.id, formData);
toast.success(t("web.provider.resourcesPage.groupUpdated"));
      } else {
        await providerApi.createResourceGroup(formData);
toast.success(t("web.provider.resourcesPage.groupCreated"));
      }
      onSuccess();
      onOpenChange(false);
    } catch (error) {
      console.error("Failed to save resource group:", error);
toast.error(t("web.provider.resourcesPage.saveGroupFailed"));
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
<DialogTitle>{group ? t("web.provider.resourcesPage.editGroupTitle") : t("web.provider.resourcesPage.newGroupTitle")}</DialogTitle>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
<Label htmlFor="name">{t("web.provider.resourcesPage.groupName")}</Label>
            <Input
              id="name"
              value={formData.name}
              onChange={(e) => setFormData({ ...formData, name: e.target.value })}
              required
            />
          </div>

          <div>
<Label htmlFor="description">{t("web.provider.common.description")}</Label>
            <Textarea
              id="description"
              value={formData.description}
              onChange={(e) => setFormData({ ...formData, description: e.target.value })}
              rows={3}
            />
          </div>

          <div>
<Label>{t("web.provider.resourcesPage.title")}</Label>
            <div className="border rounded-lg p-4 max-h-60 overflow-y-auto">
              {resources.length === 0 ? (
<p className="text-sm text-gray-500">{t("web.provider.resourcesPage.noResourcesAvailable")}</p>
              ) : (
                <div className="space-y-2">
                  {resources.map((resource) => (
                    <div key={resource.id} className="flex items-center gap-2">
                      <Checkbox
                        id={`resource-${resource.id}`}
                        checked={formData.resource_ids.includes(resource.id)}
                        onCheckedChange={() => handleToggleResource(resource.id)}
                      />
                      <Label
                        htmlFor={`resource-${resource.id}`}
                        className="cursor-pointer flex-1"
                      >
{t("web.provider.resourcesPage.resourceWithType", { name: resource.name, type: t(`web.provider.resourcesPage.type${resource.type.charAt(0).toUpperCase()}${resource.type.slice(1)}`) })}
                      </Label>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Checkbox
              id="is_active"
              checked={formData.is_active}
              onCheckedChange={(checked) =>
                setFormData({ ...formData, is_active: !!checked })
              }
            />
            <Label htmlFor="is_active" className="cursor-pointer">
              {t("web.provider.common.active")}
            </Label>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={isLoading}
            >
              {t("web.provider.common.cancel")}
            </Button>
            <Button
              type="submit"
              disabled={isLoading}
              className="bg-primary hover:bg-primary-hover"
            >
{isLoading ? t("web.provider.common.saving") : group ? t("web.provider.common.update") : t("web.provider.common.create")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
