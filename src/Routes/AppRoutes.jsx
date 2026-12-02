// src/Routes/AppRoutes.jsx
import React from "react";
import { Routes, Route } from "react-router-dom";
import Dashboard from "../components/Dashboard";
import Farmerdata from "../pages/Farmerdata";
import Landparceldata from "../pages/Landparceldata";
import ProtectedRoute from "../Auth/ProtectedRoute";
import Help from "../pages/Help";
import Fileconverter from "../pages/Fileconverter";
import Visualization from "../pages/Visualization";
import DocumentUploading from "../pages/DocumentUploading";
import WeeklyUpdate from "../pages/WeeklyUpdate";
import LpdataVisualization from "../pages/LpdataVisualization";
import TreeDataUpload from "../pages/TreeDatauploading";
import GeoCordinate from "../pages/GeoCordinate";
import EligibleParcelDB from "../pages/EligibleParcelDB";

const AppRoutes = () => (
  <Routes>
    <Route path="/" element={<Dashboard />} />
    <Route path="/Help" element={<Help />} />
    <Route path="/Fileconverter" element={<Fileconverter />} />
    <Route path="/geo-cordinate" element={<GeoCordinate />} />
    {/* Protected Routes */}
    <Route element={<ProtectedRoute />}>
      <Route path="/farmer-data" element={<Farmerdata />} />
      <Route path="/land-parcel-data" element={<Landparceldata />} />
      <Route path="/Visualization" element={<Visualization />} />
      <Route path="/DocumentUploading" element={<DocumentUploading />} />
      <Route path="/WeeklyUpdate" element={<WeeklyUpdate />} />
      <Route path="/LpdataVisualization" element={<LpdataVisualization />}/>
      <Route path="/tree-data-upload" element={<TreeDataUpload />}/>
      <Route path="/eligible-parcel-data" element={<EligibleParcelDB />} /> {/* 👈 new */}

    </Route>
  </Routes>
);

export default AppRoutes;
